//! Zhipu / Z.AI GLM pricing, cost calculation, and ZCode CLI usage ingest.
//! Kept separate from Anthropic (`cc.rs`) because GLM is an independent provider
//! with its own per-token rates and cache-read discount.
//!
//! ZCode writes local model I/O rollout JSONL files under
//! `~/.zcode/cli/rollout/model-io-*.jsonl`. We retain only token counts, model,
//! timestamp, session/request id, and tool-call names; prompt/response content
//! is never stored.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use crate::analytics::stats::{CcUsageRow, StatsDb};

/// Resolve the ZCode data directory: `ZCODE_DIR` if set, else `~/.zcode`.
pub fn zcode_dir() -> Option<PathBuf> {
    if let Ok(d) = std::env::var("ZCODE_DIR") {
        if !d.trim().is_empty() {
            return Some(PathBuf::from(d));
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(PathBuf::from(home).join(".zcode"))
}

/// Per-million-token prices `(input, cache_read, output)` in USD for GLM models
/// (Z.ai / Zhipu AI pay-as-you-go API rate card).
pub fn price_per_mtok(model: &str) -> Option<(f64, f64, f64)> {
    let m = model.to_ascii_lowercase();
    if !m.contains("glm") {
        return None;
    }
    if m.contains("glm-5.4") || m.contains("glm-5.3") || m.contains("glm-5.2") {
        if m.contains("flashx") {
            Some((0.37, 0.075, 1.25))
        } else if m.contains("flash") {
            Some((0.15, 0.03, 0.50))
        } else {
            Some((1.40, 0.26, 4.40))
        }
    } else if m.contains("glm-5") {
        if m.contains("flashx") {
            Some((0.37, 0.075, 1.25))
        } else if m.contains("flash") {
            Some((0.15, 0.03, 0.50))
        } else {
            Some((1.00, 0.20, 3.20))
        }
    } else if m.contains("glm-4.7") {
        if m.contains("flashx") {
            Some((0.07, 0.01, 0.40))
        } else if m.contains("flash") {
            Some((0.0, 0.0, 0.0))
        } else {
            Some((0.60, 0.11, 2.20))
        }
    } else if m.contains("air") {
        Some((0.20, 0.03, 1.10))
    } else if m.contains("flash") {
        Some((0.10, 0.02, 0.10))
    } else {
        // glm-4.5 / glm-4.6 and other GLM flagship variants
        Some((0.60, 0.11, 2.20))
    }
}

/// USD cost for one GLM message's token usage.
pub fn cost_for(
    model: &str,
    input: i64,
    output: i64,
    cache_create: i64,
    cache_read: i64,
) -> f64 {
    let Some((pin, pcached, pout)) = price_per_mtok(model) else {
        return 0.0;
    };
    ((input + cache_create) as f64 * pin + cache_read as f64 * pcached + output as f64 * pout)
        / 1_000_000.0
}

fn parse_zcode_line(line: &str) -> Option<CcUsageRow> {
    let v: Value = serde_json::from_str(line).ok()?;
    let ts = v
        .get("completedAt")
        .or_else(|| v.get("startedAt"))?
        .as_str()?
        .to_string();
    let request_id = v.get("requestId")?.as_str()?;
    let model = v
        .pointer("/model/modelId")
        .or_else(|| v.pointer("/response/modelId"))?
        .as_str()?
        .trim();
    if model.is_empty() {
        return None;
    }
    let usage = v.pointer("/response/usage")?;
    let raw_input = usage.get("inputTokens").and_then(Value::as_i64).unwrap_or(0);
    let output = usage
        .get("outputTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let cache_read = usage
        .get("cacheReadTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let cache_create = usage
        .get("cacheWriteTokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    // In ZCode rollouts, `inputTokens` includes `cacheReadTokens` (inputTokens + outputTokens == totalTokens).
    let input = raw_input.saturating_sub(cache_read).max(0);
    if input + output + cache_read + cache_create == 0 {
        return None;
    }

    let session_id = v
        .get("sessionId")
        .and_then(Value::as_str)
        .map(|s| format!("zcode:{s}"));

    let mut tool_counts: HashMap<String, i64> = HashMap::new();
    if let Some(calls) = v.pointer("/response/toolCalls").and_then(Value::as_array) {
        for call in calls {
            let name = call
                .get("toolName")
                .or_else(|| call.get("name"))
                .and_then(Value::as_str);
            if let Some(name) = name {
                if !name.is_empty() {
                    *tool_counts.entry(name.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    let mut tool_uses: Vec<(String, i64)> = tool_counts.into_iter().collect();
    tool_uses.sort_by(|a, b| a.0.cmp(&b.0));

    Some(CcUsageRow {
        message_id: format!("zcode:{request_id}"),
        ts,
        model: model.to_string(),
        input,
        output,
        cache_create,
        cache_read,
        cost: cost_for(model, input, output, cache_create, cache_read),
        session_id,
        project: None,
        is_subagent: false,
        agent_name: None,
        agent_id: None,
        tool_uses,
        service_tier: None,
        git_commits: 0,
        git_pushes: 0,
    })
}

fn parse_zcode_file(path: &Path, start_offset: u64) -> (Vec<CcUsageRow>, u64) {
    let Ok(mut file) = File::open(path) else {
        return (Vec::new(), start_offset);
    };
    if file.seek(SeekFrom::Start(start_offset)).is_err() {
        return (Vec::new(), start_offset);
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut byte_offset = start_offset;
    let mut rows = Vec::new();
    loop {
        line.clear();
        let bytes = match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(bytes) => bytes,
        };
        if !line.ends_with('\n') {
            break;
        }
        byte_offset += bytes as u64;
        if let Some(row) = parse_zcode_line(line.trim_end_matches(['\r', '\n'])) {
            rows.push(row);
        }
    }
    (rows, byte_offset)
}

pub(crate) fn collect_zcode_rollouts(base: &Path) -> Vec<PathBuf> {
    let rollout = base.join("cli").join("rollout");
    let Ok(entries) = std::fs::read_dir(&rollout) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("jsonl") {
            out.push(path);
        }
    }
    out
}

fn project_from_dir(dir: Option<&str>) -> Option<String> {
    let raw = dir?.trim();
    if raw.is_empty() {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if lower.ends_with("\\workspace\\default") || lower.ends_with("/workspace/default") {
        return None;
    }
    Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn ingest_sqlite(db_path: &Path, db: &StatsDb) -> Result<usize, String> {
    let Ok(meta) = std::fs::metadata(db_path) else {
        return Ok(0);
    };
    let wal_path = db_path.with_file_name("db.sqlite-wal");
    let wal_meta = std::fs::metadata(&wal_path).ok();
    let combined_size = meta.len() as i64 + wal_meta.as_ref().map(|m| m.len() as i64).unwrap_or(0);
    let mtime = wal_meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .or_else(|| meta.modified().ok())
        .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
        .unwrap_or_default();

    let key = db_path.to_string_lossy().to_string();
    let states = db.cc_file_states().map_err(|e| e.to_string())?;
    let first_sqlite_ingest = !states.contains_key(&key);
    if let Some(previous) = states.get(&key) {
        if previous.size == combined_size && previous.mtime == mtime {
            return Ok(0);
        }
    }

    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| e.to_string())?;

    let mut stmt = conn
        .prepare(
            "SELECT m.id, m.session_id, s.directory, m.model_id,
                    COALESCE(m.completed_at, m.started_at),
                    COALESCE(m.input_tokens, 0),
                    COALESCE(m.output_tokens, 0),
                    COALESCE(m.cache_creation_input_tokens, 0),
                    COALESCE(m.cache_read_input_tokens, 0)
             FROM model_usage m
             LEFT JOIN session s ON s.id = m.session_id
             WHERE m.model_id IS NOT NULL AND m.model_id != ''",
        )
        .map_err(|e| e.to_string())?;

    let rows_iter = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut rows = Vec::new();
    for item in rows_iter.flatten() {
        let (id, session_id, directory, model, ts_ms, raw_input, output, cache_create, cache_read) =
            item;
        let model = model.trim();
        if model.is_empty() {
            continue;
        }
        let Some(ms) = ts_ms else { continue };
        let Some(dt) = Utc.timestamp_millis_opt(ms).single() else {
            continue;
        };
        let input = raw_input.saturating_sub(cache_read).max(0);
        if input + output + cache_create + cache_read == 0 {
            continue;
        }
        rows.push(CcUsageRow {
            message_id: format!("zcode-db:{id}"),
            ts: dt.to_rfc3339(),
            model: model.to_string(),
            input,
            output,
            cache_create,
            cache_read,
            cost: cost_for(model, input, output, cache_create, cache_read),
            session_id: session_id.map(|s| format!("zcode:{s}")),
            project: project_from_dir(directory.as_deref()),
            is_subagent: false,
            agent_name: None,
            agent_id: None,
            tool_uses: Vec::new(),
            service_tier: None,
            git_commits: 0,
            git_pushes: 0,
        });
    }

    if first_sqlite_ingest {
        // Remove legacy rollout rows (`zcode:<uuid>`) so they are not double-counted with `zcode-db:`.
        let _ = db.cc_delete_by_message_prefix("zcode:");
    }
    let inserted = if !rows.is_empty() {
        db.cc_upsert(&rows).map_err(|e| e.to_string())?
    } else {
        0
    };
    db.cc_set_file_state(&key, combined_size, &mtime, 0, None)
        .map_err(|e| e.to_string())?;
    Ok(inserted)
}

pub fn ingest(base: &Path, db: &StatsDb) -> Result<usize, String> {
    let sqlite_path = base.join("cli").join("db").join("db.sqlite");
    if sqlite_path.is_file() {
        return ingest_sqlite(&sqlite_path, db);
    }
    let files = collect_zcode_rollouts(base);
    if files.is_empty() {
        return Ok(0);
    }
    let mut states = db.cc_file_states().map_err(|e| e.to_string())?;
    let mut inserted = 0;
    for path in files {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        let size = meta.len() as i64;
        let mtime = meta
            .modified()
            .ok()
            .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
            .unwrap_or_default();
        let key = path.to_string_lossy().to_string();
        let state = states.remove(&key);
        if let Some(previous) = state.as_ref() {
            if previous.size == size && previous.mtime == mtime {
                continue;
            }
        }
        let start_offset = state
            .as_ref()
            .filter(|previous| {
                size > previous.size
                    && previous.byte_offset >= 0
                    && previous.byte_offset <= previous.size
            })
            .map(|previous| previous.byte_offset as u64)
            .unwrap_or(0);
        let (rows, byte_offset) = parse_zcode_file(&path, start_offset);
        if !rows.is_empty() {
            inserted += db.cc_upsert(&rows).map_err(|e| e.to_string())?;
        }
        db.cc_set_file_state(&key, size, &mtime, byte_offset as i64, None)
            .map_err(|e| e.to_string())?;
    }
    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pricing_by_glm_family() {
        assert!((cost_for("glm-5.4", 1_000_000, 1_000_000, 0, 0) - 5.80).abs() < 1e-6);
        assert!((cost_for("glm-5.3", 1_000_000, 1_000_000, 0, 0) - 5.80).abs() < 1e-6);
        assert!((cost_for("glm-5.3-flashx", 1_000_000, 1_000_000, 0, 0) - 1.62).abs() < 1e-6);
        assert!((cost_for("glm-5.3-flash", 1_000_000, 1_000_000, 0, 0) - 0.65).abs() < 1e-6);
        assert!((cost_for("glm-5", 1_000_000, 1_000_000, 0, 0) - 4.20).abs() < 1e-6);
        assert!((cost_for("glm-4.7", 1_000_000, 1_000_000, 0, 0) - 2.80).abs() < 1e-6);
        assert!((cost_for("glm-4.7-flashx", 1_000_000, 1_000_000, 0, 0) - 0.47).abs() < 1e-6);
        assert_eq!(cost_for("glm-4.7-flash", 1_000_000, 1_000_000, 0, 0), 0.0);
        assert!((cost_for("glm-4.5-air", 1_000_000, 1_000_000, 0, 0) - 1.30).abs() < 1e-6);
        // cache read is $0.26/M for glm-5.4, cache create has no surcharge (1.0x = $1.40/M)
        assert!((cost_for("glm-5.4", 0, 0, 1_000_000, 1_000_000) - 1.66).abs() < 1e-6);
        assert_eq!(cost_for("claude-opus-4-7", 1_000_000, 1_000_000, 0, 0), 0.0);
    }

    #[test]
    fn parses_zcode_rollout_line() {
        let line = r#"{"completedAt":"2026-11-30T07:52:33.970Z","requestId":"req-1","sessionId":"sess_abc","model":{"modelId":"GLM-5.4"},"response":{"usage":{"inputTokens":26212,"outputTokens":251,"totalTokens":26463,"cacheReadTokens":21184,"cacheWriteTokens":0}}}"#;
        let row = parse_zcode_line(line).unwrap();
        assert_eq!(row.message_id, "zcode:req-1");
        assert_eq!(row.session_id.as_deref(), Some("zcode:sess_abc"));
        assert_eq!(row.model, "GLM-5.4");
        assert_eq!(row.input, 5028);
        assert_eq!(row.cache_read, 21184);
        assert_eq!(row.output, 251);
        assert!(row.cost > 0.0);
    }
}
