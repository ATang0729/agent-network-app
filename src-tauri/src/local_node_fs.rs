//! 桌面端同机节点只读资源零 Hub 受控直读（#5994）：
//!
//! 覆盖三类高频只读面板，打开耗时 ≤ 100ms（含按账号隔离的内存缓存）：
//! 1. 规则文件（`CLAUDE.md` / `AGENTS.md`）
//! 2. 节点技能列表与正文（`SKILL.md`）
//! 3. 项目文件夹目录浏览与文件预览
//!
//! 安全与多账号隔离硬红线（完全沿用 #5987 `local_logs.rs` 口径）：
//! - 前端仅传 `node_id` + 受控相对名/相对路径，绝不传任何绝对路径；
//! - Rust 侧先经 `ensure_hub_authorized` + `resolve_local_node_by_id` 双重核验（`config.json` 强匹配 `node_id`）；
//! - 整条路径逐段拒绝符号链接与 `..` 逃逸，canonicalize 必须严格落在受控根目录内；
//! - 所有输出文本复用 `LocalLogRedactor` 同口径脱敏；凭据文件（`.env*`/`secrets.env`/`*.pem` 等）直接标 `secret` 不读字节；
//! - 内存缓存严格以 `sha256(server_url|token|network_id)` 为键前缀，切账号零串台。

use crate::local_logs::{
    auth_scope_fingerprint, ensure_hub_authorized, eq_path_name, has_no_symlink_along_path,
    home_dir, now_epoch_secs, read_bounded_utf8, resolve_local_node_by_id, validate_node_id,
    LocalLogRedactor, VerifiedNode,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::UNIX_EPOCH,
};

const MAX_RULES_BYTES: u64 = 512 * 1024;
const MAX_SKILL_BYTES: u64 = 512 * 1024;
const MAX_FILE_PREVIEW_BYTES: u64 = 256 * 1024;
const MAX_DIR_ENTRIES: usize = 500;
const MAX_SKILLS_PER_ROOT: usize = 200;
const RESOURCE_CACHE_TTL_SECS: u64 = 5;
const RESOURCE_CACHE_MAX_ENTRIES: usize = 128;

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum LocalNodeResourceRequest {
    ReadRules {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
    },
    ListSkills {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
    },
    ReadSkill {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
        name: String,
    },
    ListFiles {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
        #[serde(default)]
        path: String,
    },
    ReadFile {
        node_id: String,
        server_url: String,
        token: String,
        network_id: Option<String>,
        path: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LocalSkillSummary {
    pub name: String,
    pub scope: String,
    pub path_rel: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LocalSkillDetail {
    pub name: String,
    pub scope: String,
    pub path_rel: String,
    pub description: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LocalFileEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_descend: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LocalFilesListing {
    pub path: String,
    pub entries: Vec<LocalFileEntry>,
    pub truncated: bool,
    pub total: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LocalFileContent {
    pub path: String,
    pub name: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum LocalNodeResourceResponse {
    ReadRules {
        matched: bool,
        file_name: Option<String>,
        exists: bool,
        content: String,
        error: Option<String>,
    },
    ListSkills {
        matched: bool,
        skills: Vec<LocalSkillSummary>,
        roots: Vec<String>,
        warnings: Vec<String>,
        error: Option<String>,
    },
    ReadSkill {
        matched: bool,
        skill: Option<LocalSkillDetail>,
        error: Option<String>,
    },
    ListFiles {
        matched: bool,
        listing: Option<LocalFilesListing>,
        error: Option<String>,
    },
    ReadFile {
        matched: bool,
        file: Option<LocalFileContent>,
        error: Option<String>,
    },
}

// ── 按账号作用域严格隔离的内存只读缓存（TTL = 5s，避免重复扫描目录）──

#[derive(Clone, Debug)]
struct CachedResourceEntry {
    cached_at: u64,
    payload: LocalNodeResourceResponse,
}

static RESOURCE_CACHE: LazyLock<Mutex<HashMap<String, CachedResourceEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cache_key(scope: &str, node_id: &str, op: &str, sub: &str) -> String {
    format!("{scope}|{node_id}|{op}|{sub}")
}

fn peek_resource_cache(key: &str, now: u64) -> Option<LocalNodeResourceResponse> {
    let guard = RESOURCE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let hit = guard.get(key)?;
    if now.saturating_sub(hit.cached_at) <= RESOURCE_CACHE_TTL_SECS {
        Some(hit.payload.clone())
    } else {
        None
    }
}

fn put_resource_cache(key: String, now: u64, payload: &LocalNodeResourceResponse) {
    let mut guard = RESOURCE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= RESOURCE_CACHE_MAX_ENTRIES && !guard.contains_key(&key) {
        if let Some(oldest) = guard
            .iter()
            .min_by_key(|(_, v)| v.cached_at)
            .map(|(k, _)| k.clone())
        {
            guard.remove(&oldest);
        }
    }
    guard.insert(
        key,
        CachedResourceEntry {
            cached_at: now,
            payload: payload.clone(),
        },
    );
}

#[cfg(test)]
fn clear_resource_cache() {
    RESOURCE_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

// ── 路径与文件名安全校验 ──

fn redact_multiline(redactor: &LocalLogRedactor, text: &str) -> String {
    let normalized = text.replace("\r\n", "\n");
    normalized
        .split('\n')
        .map(|line| redactor.redact(line))
        .collect::<Vec<_>>()
        .join("\n")
}

fn mtime_ms(meta: &fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
}

fn is_valid_skill_name(name: &str) -> bool {
    let n = name.trim();
    !n.is_empty()
        && n.len() <= 64
        && n != "."
        && n != ".."
        && n.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) fn normalize_rel_path(raw: &str) -> Option<String> {
    if raw.contains('\0')
        || raw.contains('\\')
        || raw.starts_with('/')
        || raw.starts_with('~')
        || (raw.len() >= 2 && raw.as_bytes()[0].is_ascii_alphabetic() && raw.as_bytes()[1] == b':')
    {
        return None;
    }
    let mut segs: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return None;
        }
        segs.push(seg);
    }
    Some(segs.join("/"))
}

/// 在 `canonical_root` 下逐段拼接相对路径，每一步都拒绝符号链接，最终 `canonicalize` 必须仍在 `canonical_root` 之内。
fn resolve_confined_rel_path(canonical_root: &Path, rel: &str) -> Option<PathBuf> {
    let norm = normalize_rel_path(rel)?;
    let mut cur = canonical_root.to_path_buf();
    if !norm.is_empty() {
        for seg in norm.split('/') {
            cur.push(seg);
            let meta = fs::symlink_metadata(&cur).ok()?;
            if meta.file_type().is_symlink() {
                return None;
            }
        }
    }
    let canon = fs::canonicalize(&cur).ok()?;
    if !canon.starts_with(canonical_root) {
        return None;
    }
    Some(canon)
}

fn is_skipped_dir_name(name: &str) -> bool {
    eq_path_name(name, "node_modules") || eq_path_name(name, ".git")
}

fn is_secret_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == ".env" || lower.starts_with(".env.") || lower.ends_with(".env") {
        return true;
    }
    if matches!(
        lower.as_str(),
        "secrets.env"
            | "auth.json"
            | "credentials.json"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | ".npmrc"
            | ".netrc"
            | ".pypirc"
    ) {
        return true;
    }
    if lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".jks")
        || lower.ends_with(".keystore")
    {
        return true;
    }
    lower.contains("secret") || lower.contains("token") || lower.contains("passwd") || lower.contains("password")
}

// ── 1. 规则文件直读 ──

fn expected_rules_file_name(runtime: Option<&str>) -> &'static str {
    match runtime {
        Some(rt) if rt.to_ascii_lowercase().contains("claude") => "CLAUDE.md",
        _ => "AGENTS.md",
    }
}

fn read_rules_inner(verified: &VerifiedNode) -> LocalNodeResourceResponse {
    let Some(ref workdir) = verified.workdir else {
        return LocalNodeResourceResponse::ReadRules {
            matched: false,
            file_name: None,
            exists: false,
            content: String::new(),
            error: None,
        };
    };
    let file_name = expected_rules_file_name(verified.runtime.as_deref()).to_owned();
    let target = workdir.join(&file_name);
    match fs::symlink_metadata(&target) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => LocalNodeResourceResponse::ReadRules {
            matched: true,
            file_name: Some(file_name),
            exists: false,
            content: String::new(),
            error: None,
        },
        Err(_) => LocalNodeResourceResponse::ReadRules {
            matched: true,
            file_name: Some(file_name),
            exists: false,
            content: String::new(),
            error: Some("无法读取该节点的规则文件，请检查本机目录权限后重试".to_owned()),
        },
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return LocalNodeResourceResponse::ReadRules {
                    matched: true,
                    file_name: Some(file_name),
                    exists: false,
                    content: String::new(),
                    error: Some("规则文件指向受限目录外部（符号链接已拦截），请检查工作目录".to_owned()),
                };
            }
            let Ok(canon) = fs::canonicalize(&target) else {
                return LocalNodeResourceResponse::ReadRules {
                    matched: true,
                    file_name: Some(file_name),
                    exists: false,
                    content: String::new(),
                    error: Some("规则文件无法定位，请检查本机目录状态".to_owned()),
                };
            };
            if !canon.starts_with(workdir) || canon.parent() != Some(workdir.as_path()) {
                return LocalNodeResourceResponse::ReadRules {
                    matched: true,
                    file_name: Some(file_name),
                    exists: false,
                    content: String::new(),
                    error: Some("规则文件超出工作目录安全范围，已拒绝读取".to_owned()),
                };
            }
            let Some(raw) = read_bounded_utf8(&canon, MAX_RULES_BYTES) else {
                return LocalNodeResourceResponse::ReadRules {
                    matched: true,
                    file_name: Some(file_name),
                    exists: true,
                    content: String::new(),
                    error: Some("规则文件过大或不是有效的 UTF-8 文本，无法直接预览".to_owned()),
                };
            };
            LocalNodeResourceResponse::ReadRules {
                matched: true,
                file_name: Some(file_name),
                exists: true,
                content: redact_multiline(&verified.redactor, &raw),
                error: None,
            }
        }
    }
}

// ── 2. 技能列表与正文直读 ──

struct SkillRootSpec {
    dir: PathBuf,
    display_root: String,
    scope: &'static str,
    origin: Option<&'static str>,
}

fn collect_skill_roots(verified: &VerifiedNode, home: Option<&Path>) -> Vec<SkillRootSpec> {
    let mut roots = Vec::new();
    if let Some(ref wd) = verified.workdir {
        for (rel, display, origin) in [
            (".agents/skills", ".agents/skills", None),
            (".agents/team-skills", ".agents/team-skills", Some("team")),
            (".claude/skills", ".claude/skills", None),
            (".codex/skills", ".codex/skills", None),
        ] {
            if let Some(canon) = resolve_confined_rel_path(wd, rel) {
                if canon.is_dir() {
                    roots.push(SkillRootSpec {
                        dir: canon,
                        display_root: display.to_owned(),
                        scope: "project",
                        origin,
                    });
                }
            }
        }
    }
    if let Some(home_p) = home {
        if has_no_symlink_along_path(home_p) {
            if let Ok(canon_home) = fs::canonicalize(home_p) {
                for (rel, display) in [
                    (".agents/skills", "~/.agents/skills"),
                    (".claude/skills", "~/.claude/skills"),
                    (".codex/skills", "~/.codex/skills"),
                ] {
                    if let Some(canon) = resolve_confined_rel_path(&canon_home, rel) {
                        if canon.is_dir() {
                            roots.push(SkillRootSpec {
                                dir: canon,
                                display_root: display.to_owned(),
                                scope: "user",
                                origin: None,
                            });
                        }
                    }
                }
            }
        }
    }
    roots
}

fn parse_skill_frontmatter_description(raw: &str) -> String {
    let trimmed = raw.trim_start_matches('\u{feff}');
    if !trimmed.starts_with("---") {
        return String::new();
    }
    let mut lines = trimmed.lines();
    if lines.next().map(str::trim) != Some("---") {
        return String::new();
    }
    for line in lines {
        let t = line.trim();
        if t == "---" {
            break;
        }
        if let Some(rest) = t.strip_prefix("description:") {
            let mut val = rest.trim();
            if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
                || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
            {
                val = &val[1..val.len() - 1];
            }
            return val.chars().take(240).collect();
        }
    }
    String::new()
}

fn read_confined_skill_file(root: &Path, dir_name: &str) -> Option<String> {
    if !is_valid_skill_name(dir_name) {
        return None;
    }
    let skill_dir = root.join(dir_name);
    let dir_meta = fs::symlink_metadata(&skill_dir).ok()?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return None;
    }
    let canon_dir = fs::canonicalize(&skill_dir).ok()?;
    if !canon_dir.starts_with(root) || canon_dir.parent() != Some(root) {
        return None;
    }
    let skill_md = canon_dir.join("SKILL.md");
    let md_meta = fs::symlink_metadata(&skill_md).ok()?;
    if md_meta.file_type().is_symlink() || !md_meta.is_file() {
        return None;
    }
    let canon_md = fs::canonicalize(&skill_md).ok()?;
    if !canon_md.starts_with(&canon_dir) || canon_md.parent() != Some(canon_dir.as_path()) {
        return None;
    }
    read_bounded_utf8(&canon_md, MAX_SKILL_BYTES)
}

fn list_skills_inner(verified: &VerifiedNode, home: Option<&Path>) -> LocalNodeResourceResponse {
    if verified.workdir.is_none() {
        return LocalNodeResourceResponse::ListSkills {
            matched: false,
            skills: Vec::new(),
            roots: Vec::new(),
            warnings: Vec::new(),
            error: None,
        };
    }
    let root_specs = collect_skill_roots(verified, home);
    let mut skills = Vec::new();
    let mut seen = HashSet::new();
    let mut roots = Vec::new();
    for spec in &root_specs {
        roots.push(spec.display_root.clone());
        let Ok(entries) = fs::read_dir(&spec.dir) else {
            continue;
        };
        let mut names: Vec<String> = entries
            .flatten()
            .take(MAX_SKILLS_PER_ROOT)
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| is_valid_skill_name(n))
            .collect();
        names.sort();
        for name in names {
            if seen.contains(&name) {
                continue;
            }
            let Some(raw) = read_confined_skill_file(&spec.dir, &name) else {
                continue;
            };
            seen.insert(name.clone());
            let desc = verified
                .redactor
                .redact(&parse_skill_frontmatter_description(&raw));
            skills.push(LocalSkillSummary {
                path_rel: format!("{}/{}/SKILL.md", spec.display_root, name),
                name,
                scope: spec.scope.to_owned(),
                description: desc,
                origin: spec.origin.map(ToOwned::to_owned),
            });
        }
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    LocalNodeResourceResponse::ListSkills {
        matched: true,
        skills,
        roots,
        warnings: Vec::new(),
        error: None,
    }
}

fn read_skill_inner(
    verified: &VerifiedNode,
    home: Option<&Path>,
    name: &str,
) -> LocalNodeResourceResponse {
    if verified.workdir.is_none() {
        return LocalNodeResourceResponse::ReadSkill {
            matched: false,
            skill: None,
            error: None,
        };
    }
    if !is_valid_skill_name(name) {
        return LocalNodeResourceResponse::ReadSkill {
            matched: true,
            skill: None,
            error: Some("技能名称格式不合法，已拒绝读取".to_owned()),
        };
    }
    let root_specs = collect_skill_roots(verified, home);
    for spec in &root_specs {
        if let Some(raw) = read_confined_skill_file(&spec.dir, name) {
            let description = verified
                .redactor
                .redact(&parse_skill_frontmatter_description(&raw));
            let content = redact_multiline(&verified.redactor, &raw);
            return LocalNodeResourceResponse::ReadSkill {
                matched: true,
                skill: Some(LocalSkillDetail {
                    name: name.to_owned(),
                    scope: spec.scope.to_owned(),
                    path_rel: format!("{}/{}/SKILL.md", spec.display_root, name),
                    description,
                    content,
                    origin: spec.origin.map(ToOwned::to_owned),
                }),
                error: None,
            };
        }
    }
    LocalNodeResourceResponse::ReadSkill {
        matched: true,
        skill: None,
        error: Some("未在节点受控技能目录中找到该技能，请刷新技能列表后重试".to_owned()),
    }
}

// ── 3. 项目文件夹目录与文件预览直读 ──

fn list_files_inner(verified: &VerifiedNode, rel_path: &str) -> LocalNodeResourceResponse {
    let Some(ref workdir) = verified.workdir else {
        return LocalNodeResourceResponse::ListFiles {
            matched: false,
            listing: None,
            error: None,
        };
    };
    let Some(norm_path) = normalize_rel_path(rel_path) else {
        return LocalNodeResourceResponse::ListFiles {
            matched: true,
            listing: None,
            error: Some("目录路径不合法，仅允许浏览节点工作目录以内的相对路径".to_owned()),
        };
    };
    let Some(target_dir) = resolve_confined_rel_path(workdir, &norm_path) else {
        return LocalNodeResourceResponse::ListFiles {
            matched: true,
            listing: None,
            error: Some("目标目录不存在或指向工作目录外部（符号链接已拦截）".to_owned()),
        };
    };
    if !target_dir.is_dir() {
        return LocalNodeResourceResponse::ListFiles {
            matched: true,
            listing: None,
            error: Some("目标不是可浏览的目录，请返回上一级重试".to_owned()),
        };
    }
    let Ok(read_dir) = fs::read_dir(&target_dir) else {
        return LocalNodeResourceResponse::ListFiles {
            matched: true,
            listing: None,
            error: Some("没有权限读取该目录，请检查本机目录权限".to_owned()),
        };
    };

    let mut all_entries: Vec<LocalFileEntry> = Vec::new();
    for entry in read_dir.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let ft = meta.file_type();
        let entry_type = if ft.is_symlink() {
            "symlink"
        } else if ft.is_dir() {
            "dir"
        } else if ft.is_file() {
            "file"
        } else {
            "other"
        };
        let skipped = entry_type == "dir" && is_skipped_dir_name(&name);
        let secret = entry_type == "file" && is_secret_file_name(&name);
        let hidden_reason = if secret {
            Some("secret".to_owned())
        } else if skipped {
            Some("skipped".to_owned())
        } else {
            None
        };
        all_entries.push(LocalFileEntry {
            name,
            entry_type: entry_type.to_owned(),
            size: if entry_type == "file" && !secret {
                Some(meta.len())
            } else {
                None
            },
            mtime: mtime_ms(&meta),
            hidden_reason,
            no_descend: if skipped { Some(true) } else { None },
        });
    }

    all_entries.sort_by(|a, b| {
        let rank = |t: &str| if t == "dir" { 0u8 } else { 1u8 };
        rank(&a.entry_type)
            .cmp(&rank(&b.entry_type))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    let total = all_entries.len();
    let truncated = total > MAX_DIR_ENTRIES;
    all_entries.truncate(MAX_DIR_ENTRIES);

    LocalNodeResourceResponse::ListFiles {
        matched: true,
        listing: Some(LocalFilesListing {
            path: norm_path,
            entries: all_entries,
            truncated,
            total,
        }),
        error: None,
    }
}

fn read_file_inner(verified: &VerifiedNode, rel_path: &str) -> LocalNodeResourceResponse {
    let Some(ref workdir) = verified.workdir else {
        return LocalNodeResourceResponse::ReadFile {
            matched: false,
            file: None,
            error: None,
        };
    };
    let Some(norm_path) = normalize_rel_path(rel_path).filter(|p| !p.is_empty()) else {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: None,
            error: Some("文件路径不合法，仅允许查看工作目录以内的文件".to_owned()),
        };
    };
    let file_name = norm_path.rsplit('/').next().unwrap_or(&norm_path).to_owned();
    if is_secret_file_name(&file_name) {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: Some(LocalFileContent {
                path: norm_path,
                name: file_name,
                kind: "secret".to_owned(),
                size: None,
                mtime: None,
                content: None,
            }),
            error: None,
        };
    }
    let Some(target_file) = resolve_confined_rel_path(workdir, &norm_path) else {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: None,
            error: Some("文件不存在或指向工作目录外部（符号链接已拦截）".to_owned()),
        };
    };
    let Ok(meta) = fs::symlink_metadata(&target_file) else {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: None,
            error: Some("无法读取该文件信息，请刷新目录后重试".to_owned()),
        };
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: None,
            error: Some("该条目不是可预览的普通文件".to_owned()),
        };
    }
    let size = meta.len();
    let mtime = mtime_ms(&meta);
    if size > MAX_FILE_PREVIEW_BYTES {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: Some(LocalFileContent {
                path: norm_path,
                name: file_name,
                kind: "too_large".to_owned(),
                size: Some(size),
                mtime,
                content: None,
            }),
            error: None,
        };
    }
    let Ok(mut f) = File::open(&target_file) else {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: None,
            error: Some("没有权限打开该文件，请检查本机文件权限".to_owned()),
        };
    };
    let mut buf = Vec::with_capacity(size as usize);
    if f.take(MAX_FILE_PREVIEW_BYTES + 1).read_to_end(&mut buf).is_err() {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: None,
            error: Some("读取文件内容失败，请重试".to_owned()),
        };
    }
    if buf.len() as u64 > MAX_FILE_PREVIEW_BYTES {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: Some(LocalFileContent {
                path: norm_path,
                name: file_name,
                kind: "too_large".to_owned(),
                size: Some(buf.len() as u64),
                mtime,
                content: None,
            }),
            error: None,
        };
    }
    if buf.contains(&0) {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: Some(LocalFileContent {
                path: norm_path,
                name: file_name,
                kind: "binary".to_owned(),
                size: Some(size),
                mtime,
                content: None,
            }),
            error: None,
        };
    }
    let Ok(raw_text) = String::from_utf8(buf) else {
        return LocalNodeResourceResponse::ReadFile {
            matched: true,
            file: Some(LocalFileContent {
                path: norm_path,
                name: file_name,
                kind: "binary".to_owned(),
                size: Some(size),
                mtime,
                content: None,
            }),
            error: None,
        };
    };

    LocalNodeResourceResponse::ReadFile {
        matched: true,
        file: Some(LocalFileContent {
            path: norm_path,
            name: file_name,
            kind: "text".to_owned(),
            size: Some(size),
            mtime,
            content: Some(redact_multiline(&verified.redactor, &raw_text)),
        }),
        error: None,
    }
}

fn unmatched_for(req: &LocalNodeResourceRequest) -> LocalNodeResourceResponse {
    match req {
        LocalNodeResourceRequest::ReadRules { .. } => LocalNodeResourceResponse::ReadRules {
            matched: false,
            file_name: None,
            exists: false,
            content: String::new(),
            error: None,
        },
        LocalNodeResourceRequest::ListSkills { .. } => LocalNodeResourceResponse::ListSkills {
            matched: false,
            skills: Vec::new(),
            roots: Vec::new(),
            warnings: Vec::new(),
            error: None,
        },
        LocalNodeResourceRequest::ReadSkill { .. } => LocalNodeResourceResponse::ReadSkill {
            matched: false,
            skill: None,
            error: None,
        },
        LocalNodeResourceRequest::ListFiles { .. } => LocalNodeResourceResponse::ListFiles {
            matched: false,
            listing: None,
            error: None,
        },
        LocalNodeResourceRequest::ReadFile { .. } => LocalNodeResourceResponse::ReadFile {
            matched: false,
            file: None,
            error: None,
        },
    }
}

fn req_meta(req: &LocalNodeResourceRequest) -> (&str, &str, &str, Option<&str>, &'static str, &str) {
    match req {
        LocalNodeResourceRequest::ReadRules {
            node_id,
            server_url,
            token,
            network_id,
        } => (node_id, server_url, token, network_id.as_deref(), "rules", ""),
        LocalNodeResourceRequest::ListSkills {
            node_id,
            server_url,
            token,
            network_id,
        } => (node_id, server_url, token, network_id.as_deref(), "skills_list", ""),
        LocalNodeResourceRequest::ReadSkill {
            node_id,
            server_url,
            token,
            network_id,
            name,
        } => (node_id, server_url, token, network_id.as_deref(), "skill_read", name),
        LocalNodeResourceRequest::ListFiles {
            node_id,
            server_url,
            token,
            network_id,
            path,
        } => (node_id, server_url, token, network_id.as_deref(), "files_list", path),
        LocalNodeResourceRequest::ReadFile {
            node_id,
            server_url,
            token,
            network_id,
            path,
        } => (node_id, server_url, token, network_id.as_deref(), "file_read", path),
    }
}

/// 单一受控只读直读命令：覆盖规则文件、技能列表/正文、项目文件夹目录/文件预览。
/// 前端绝不传绝对路径，仅传 `node_id` 与相对名/路径，由 Rust 侧双重核验 + 禁软链逃逸 + 脱敏 + 按账号缓存。
#[tauri::command]
pub async fn read_local_node_resource(
    req: LocalNodeResourceRequest,
) -> Result<LocalNodeResourceResponse, String> {
    let (node_id, server_url, token, network_id, op_name, sub_key) = req_meta(&req);
    if validate_node_id(node_id).is_err() || token.trim().is_empty() || server_url.trim().is_empty() {
        return Ok(unmatched_for(&req));
    }
    let home = home_dir();
    let Some(hub_config_path) =
        ensure_hub_authorized(server_url, token, network_id, node_id, home.as_deref()).await
    else {
        return Ok(unmatched_for(&req));
    };
    let scope = auth_scope_fingerprint(server_url, token, network_id);
    let ckey = cache_key(&scope, node_id, op_name, sub_key);
    let now = now_epoch_secs();
    if let Some(hit) = peek_resource_cache(&ckey, now) {
        return Ok(hit);
    }
    let Some(verified) = resolve_local_node_by_id(node_id, hub_config_path.as_deref(), home.as_deref())
    else {
        return Ok(unmatched_for(&req));
    };
    let res = match &req {
        LocalNodeResourceRequest::ReadRules { .. } => read_rules_inner(&verified),
        LocalNodeResourceRequest::ListSkills { .. } => list_skills_inner(&verified, home.as_deref()),
        LocalNodeResourceRequest::ReadSkill { name, .. } => {
            read_skill_inner(&verified, home.as_deref(), name)
        }
        LocalNodeResourceRequest::ListFiles { path, .. } => list_files_inner(&verified, path),
        LocalNodeResourceRequest::ReadFile { path, .. } => read_file_inner(&verified, path),
    };
    put_resource_cache(ckey, now, &res);
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;
    use tempfile::TempDir;

    fn setup_node_workspace(runtime: &str) -> (TempDir, VerifiedNode) {
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let proj = tmp.path().join("project");
        let node_dir = home.join(".anet").join("nodes").join("n_local_1");
        fs::create_dir_all(&node_dir).unwrap();
        fs::create_dir_all(&proj).unwrap();
        let cfg = serde_json::json!({
            "node_id": "n_local_1",
            "alias": "本机节点1",
            "runtime": runtime,
            "workdir": proj.to_string_lossy(),
            "token": "ntok_secret_value_1234567890",
        });
        fs::write(node_dir.join("config.json"), cfg.to_string()).unwrap();
        let verified = resolve_local_node_by_id("n_local_1", None, Some(&home)).unwrap();
        (tmp, verified)
    }

    #[test]
    fn reads_rules_redacts_secrets_and_blocks_symlink_escape() {
        let (_tmp, verified) = setup_node_workspace("claude-code-cli");
        let wd = verified.workdir.as_ref().unwrap();
        fs::write(
            wd.join("CLAUDE.md"),
            "# 规则\nAuthorization: Bearer super_secret_tok_987654\nntok_secret_value_1234567890\n",
        )
        .unwrap();

        let res = read_rules_inner(&verified);
        match res {
            LocalNodeResourceResponse::ReadRules {
                matched,
                file_name,
                exists,
                content,
                error,
            } => {
                assert!(matched && exists && error.is_none());
                assert_eq!(file_name.as_deref(), Some("CLAUDE.md"));
                assert!(!content.contains("super_secret_tok_987654"));
                assert!(!content.contains("ntok_secret_value_1234567890"));
                assert!(content.contains("[REDACTED]"));
            }
            _ => panic!("unexpected variant"),
        }

        // Symlink escape on CLAUDE.md must be rejected
        #[cfg(unix)]
        {
            let outside = _tmp.path().join("outside.txt");
            fs::write(&outside, "leaked").unwrap();
            fs::remove_file(wd.join("CLAUDE.md")).unwrap();
            std::os::unix::fs::symlink(&outside, wd.join("CLAUDE.md")).unwrap();
            match read_rules_inner(&verified) {
                LocalNodeResourceResponse::ReadRules { exists, content, error, .. } => {
                    assert!(!exists);
                    assert!(content.is_empty());
                    assert!(error.is_some());
                }
                _ => panic!("unexpected variant"),
            }
        }
    }

    #[test]
    fn lists_and_reads_skills_blocks_traversal_and_symlinks() {
        let (tmp, verified) = setup_node_workspace("codex-app-server");
        let wd = verified.workdir.as_ref().unwrap();
        let home = tmp.path().join("home");
        let good_skill = wd.join(".agents").join("skills").join("clean-ui");
        fs::create_dir_all(&good_skill).unwrap();
        fs::write(
            good_skill.join("SKILL.md"),
            "---\nname: clean-ui\ndescription: 打磨极简 UI\n---\n\n正文 api_key=sk-ant-1234567890abcdef1234\n",
        )
        .unwrap();

        #[cfg(unix)]
        {
            let outside_dir = tmp.path().join("outside-skill");
            fs::create_dir_all(&outside_dir).unwrap();
            fs::write(outside_dir.join("SKILL.md"), "should not escape").unwrap();
            std::os::unix::fs::symlink(
                &outside_dir,
                wd.join(".agents").join("skills").join("evil-link"),
            )
            .unwrap();
        }

        match list_skills_inner(&verified, Some(&home)) {
            LocalNodeResourceResponse::ListSkills { matched, skills, roots, .. } => {
                assert!(matched);
                assert_eq!(skills.len(), 1);
                assert_eq!(skills[0].name, "clean-ui");
                assert_eq!(skills[0].description, "打磨极简 UI");
                assert!(roots.iter().any(|r| r == ".agents/skills"));
            }
            _ => panic!("unexpected variant"),
        }

        match read_skill_inner(&verified, Some(&home), "clean-ui") {
            LocalNodeResourceResponse::ReadSkill { matched, skill, error } => {
                assert!(matched && error.is_none());
                let s = skill.unwrap();
                assert!(!s.content.contains("sk-ant-1234567890abcdef1234"));
                assert!(s.content.contains("[REDACTED]"));
            }
            _ => panic!("unexpected variant"),
        }

        // Reject traversal name
        match read_skill_inner(&verified, Some(&home), "../outside") {
            LocalNodeResourceResponse::ReadSkill { skill, error, .. } => {
                assert!(skill.is_none() && error.is_some());
            }
            _ => panic!("unexpected variant"),
        }
    }

    #[test]
    fn lists_and_reads_files_handles_secrets_skipped_redaction_and_symlinks() {
        let (_tmp, verified) = setup_node_workspace("antigravity-acp");
        let wd = verified.workdir.as_ref().unwrap();
        fs::create_dir_all(wd.join("src")).unwrap();
        fs::create_dir_all(wd.join("node_modules")).unwrap();
        fs::write(wd.join(".env"), "SECRET=super_secret_env_val").unwrap();
        fs::write(
            wd.join("src").join("app.ts"),
            "export const x = 'ok';\n// token=ghp_123456789012345678901234567890123456\n",
        )
        .unwrap();
        fs::write(wd.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();

        #[cfg(unix)]
        {
            let outside = _tmp.path().join("outside.txt");
            fs::write(&outside, "secret-outside").unwrap();
            std::os::unix::fs::symlink(&outside, wd.join("src").join("escape.txt")).unwrap();
        }

        match list_files_inner(&verified, "") {
            LocalNodeResourceResponse::ListFiles { matched, listing, error } => {
                assert!(matched && error.is_none());
                let l = listing.unwrap();
                let nm = l.entries.iter().find(|e| e.name == "node_modules").unwrap();
                assert_eq!(nm.hidden_reason.as_deref(), Some("skipped"));
                assert_eq!(nm.no_descend, Some(true));
                let env = l.entries.iter().find(|e| e.name == ".env").unwrap();
                assert_eq!(env.hidden_reason.as_deref(), Some("secret"));
                assert!(env.size.is_none());
            }
            _ => panic!("unexpected variant"),
        }

        // Secret file returns kind=secret without reading bytes
        match read_file_inner(&verified, ".env") {
            LocalNodeResourceResponse::ReadFile { file, error, .. } => {
                assert!(error.is_none());
                let f = file.unwrap();
                assert_eq!(f.kind, "secret");
                assert!(f.content.is_none());
            }
            _ => panic!("unexpected variant"),
        }

        // Normal text file is redacted
        match read_file_inner(&verified, "src/app.ts") {
            LocalNodeResourceResponse::ReadFile { file, error, .. } => {
                assert!(error.is_none());
                let f = file.unwrap();
                assert_eq!(f.kind, "text");
                let c = f.content.unwrap();
                assert!(!c.contains("ghp_123456789012345678901234567890123456"));
                assert!(c.contains("[REDACTED]"));
            }
            _ => panic!("unexpected variant"),
        }

        // Binary file
        match read_file_inner(&verified, "bin.dat") {
            LocalNodeResourceResponse::ReadFile { file, .. } => {
                assert_eq!(file.unwrap().kind, "binary");
            }
            _ => panic!("unexpected variant"),
        }

        // Path traversal & symlink escape rejected
        match read_file_inner(&verified, "../outside.txt") {
            LocalNodeResourceResponse::ReadFile { file, error, .. } => {
                assert!(file.is_none() && error.is_some());
            }
            _ => panic!("unexpected variant"),
        }
        #[cfg(unix)]
        match read_file_inner(&verified, "src/escape.txt") {
            LocalNodeResourceResponse::ReadFile { file, error, .. } => {
                assert!(file.is_none() && error.is_some());
            }
            _ => panic!("unexpected variant"),
        }
    }

    #[test]
    fn resource_cache_isolates_accounts_and_hits_under_100ms() {
        clear_resource_cache();
        let (_tmp, verified) = setup_node_workspace("antigravity-acp");
        let wd = verified.workdir.as_ref().unwrap();
        fs::write(wd.join("AGENTS.md"), "# Agent Rules").unwrap();

        let scope_a = auth_scope_fingerprint("https://hub.a", "utok_account_a", Some("net_1"));
        let scope_b = auth_scope_fingerprint("https://hub.a", "utok_account_b", Some("net_1"));
        assert_ne!(scope_a, scope_b);

        let now = now_epoch_secs();
        let key_a = cache_key(&scope_a, "n_local_1", "rules", "");
        let key_b = cache_key(&scope_b, "n_local_1", "rules", "");
        let res_a = read_rules_inner(&verified);
        put_resource_cache(key_a.clone(), now, &res_a);

        // Account B must NEVER see Account A's cached entry
        assert!(peek_resource_cache(&key_b, now).is_none());

        // Cache hit for Account A must be well under 100ms
        let t0 = Instant::now();
        let hit = peek_resource_cache(&key_a, now);
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(hit.is_some());
        assert!(elapsed_ms < 100, "cache hit took {}ms", elapsed_ms);
    }
}
