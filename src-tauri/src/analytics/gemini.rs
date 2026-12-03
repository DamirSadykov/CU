//! Antigravity CLI (`agy`) Gemini usage ingest.
//! Reads local transcript JSONL files under
//! `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`,
//! extracts per-step token usage and model from `PLANNER_RESPONSE` entries,
//! computes a cost estimate, and dedup-stores it in `StatsDb`.
//!
//! Privacy: only reads local transcript files and retains token counts, model,
//! timestamp, conversation id, and tool-call names. Prompt/response text is
//! never stored.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::analytics::cc;
use crate::analytics::stats::{CcUsageRow, StatsDb};

const GEMINI_STATE_VERSION: u32 = 2;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct GeminiFileState {
    v: u32,
    project: Option<String>,
}

/// Resolve the Antigravity CLI data directory: `ANTIGRAVITY_CLI_DIR` if set,
/// else `~/.gemini/antigravity-cli`.
pub fn gemini_dir() -> Option<PathBuf> {
    if let Ok(d) = std::env::var("ANTIGRAVITY_CLI_DIR") {
        if !d.trim().is_empty() {
            return Some(PathBuf::from(d));
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    Some(PathBuf::from(home).join(".gemini").join("antigravity-cli"))
}

/// Per-million-token prices `(input, cache_read, output)` in USD for Gemini models.
/// Falls back to `cc::price_per_mtok` / `glm::price_per_mtok` if another model is
/// recorded in an `agy` transcript.
pub fn price_per_mtok(model: &str) -> Option<(f64, f64, f64)> {
    let m = model.to_ascii_lowercase();
    if m.contains("gemini") {
        if m.contains("carbon") || m.contains("argon") {
            Some((4.00, 0.20, 20.00))
        } else if m.contains("neon") {
            Some((3.00, 0.15, 15.00))
        } else if m.contains("hydrogen") {
            Some((1.50, 0.075, 7.50))
        } else if m.contains("3.8") || m.contains("3.6") {
            Some((0.75, 0.075, 3.75))
        } else if m.contains("3.5") && (m.contains("flash-lite") || m.contains("flash_lite")) {
            Some((0.30, 0.03, 2.50))
        } else if m.contains("flash-lite") || m.contains("flash_lite") {
            Some((0.10, 0.025, 0.40))
        } else if m.contains("flash") {
            Some((0.30, 0.075, 2.50))
        } else {
            // gemini-2.5-pro / gemini-pro
            Some((1.25, 0.3125, 10.00))
        }
    } else if let Some((pin, pout)) = cc::price_per_mtok(model) {
        Some((pin, pin * 0.1, pout))
    } else {
        crate::analytics::glm::price_per_mtok(model)
    }
}

/// USD cost for one `PLANNER_RESPONSE` step's token usage.
pub fn cost_for(model: &str, input: i64, output: i64, cache_read: i64) -> f64 {
    let Some((pin, pcached, pout)) = price_per_mtok(model) else {
        return 0.0;
    };
    (input as f64 * pin + cache_read as f64 * pcached + output as f64 * pout) / 1_000_000.0
}

fn project_from_path_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let unquoted = serde_json::from_str::<String>(trimmed).unwrap_or_else(|_| trimmed.to_string());
    let lower = unquoted.to_ascii_lowercase();
    if lower.contains("\\.gemini\\")
        || lower.contains("/.gemini/")
        || lower.contains("\\appdata\\")
        || lower.contains("/appdata/")
    {
        return None;
    }
    let mut cur = Path::new(&unquoted);
    if !cur.is_absolute() {
        return None;
    }
    // Walk up looking for a `.git` marker to find the workspace root.
    loop {
        if cur.join(".git").exists() {
            return cur
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }
        cur = cur.parent()?;
    }
}

fn detect_project_from_value(v: &Value) -> Option<String> {
    let calls = v.get("tool_calls")?.as_array()?;
    for call in calls {
        let Some(args) = call.get("args").and_then(Value::as_object) else {
            continue;
        };
        for key in ["Path", "Cwd", "path", "cwd"] {
            if let Some(raw) = args.get(key).and_then(Value::as_str) {
                if let Some(proj) = project_from_path_str(raw) {
                    return Some(proj);
                }
            }
        }
    }
    None
}

fn parse_transcript_line(
    line: &str,
    conversation_id: &str,
    detected_project: &mut Option<String>,
) -> Option<CcUsageRow> {
    let v: Value = serde_json::from_str(line).ok()?;
    if v.get("type")?.as_str()? != "PLANNER_RESPONSE" {
        return None;
    }
    if detected_project.is_none() {
        *detected_project = detect_project_from_value(&v);
    }
    let model = v.get("model")?.as_str()?.trim();
    if model.is_empty() {
        return None;
    }
    let ts = v.get("created_at")?.as_str()?.to_string();
    let step_index = v.get("step_index")?.as_i64()?;
    let input = v.get("input_tokens").and_then(Value::as_i64).unwrap_or(0);
    let cache_read = v
        .get("cache_read_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output = v.get("output_tokens").and_then(Value::as_i64).unwrap_or(0);
    if input + cache_read + output == 0 {
        return None;
    }

    let mut tool_counts: HashMap<String, i64> = HashMap::new();
    if let Some(calls) = v.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            if let Some(name) = call.get("name").and_then(Value::as_str) {
                if !name.is_empty() {
                    *tool_counts.entry(name.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    let mut tool_uses: Vec<(String, i64)> = tool_counts.into_iter().collect();
    tool_uses.sort_by(|a, b| a.0.cmp(&b.0));

    Some(CcUsageRow {
        message_id: format!("agy:{conversation_id}:{step_index}"),
        ts,
        model: model.to_string(),
        input,
        output,
        cache_create: 0,
        cache_read,
        cost: cost_for(model, input, output, cache_read),
        session_id: Some(format!("agy:{conversation_id}")),
        project: detected_project.clone(),
        is_subagent: false,
        agent_name: None,
        agent_id: None,
        tool_uses,
        service_tier: None,
        git_commits: 0,
        git_pushes: 0,
    })
}

fn parse_transcript_file(
    path: &Path,
    conversation_id: &str,
    start_offset: u64,
    initial_project: Option<String>,
) -> (Vec<CcUsageRow>, u64, Option<String>) {
    let Ok(mut file) = File::open(path) else {
        return (Vec::new(), start_offset, initial_project);
    };
    if file.seek(SeekFrom::Start(start_offset)).is_err() {
        return (Vec::new(), start_offset, initial_project);
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut byte_offset = start_offset;
    let mut rows = Vec::new();
    let mut project = initial_project;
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
        if let Some(row) = parse_transcript_line(
            line.trim_end_matches(['\r', '\n']),
            conversation_id,
            &mut project,
        ) {
            rows.push(row);
        }
    }
    if let Some(ref proj) = project {
        for row in &mut rows {
            if row.project.is_none() {
                row.project = Some(proj.clone());
            }
        }
    }
    (rows, byte_offset, project)
}

pub(crate) fn collect_transcripts(base: &Path) -> Vec<(String, PathBuf)> {
    let brain = base.join("brain");
    let Ok(entries) = std::fs::read_dir(&brain) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(conv_id) = dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let transcript = dir
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if transcript.is_file() {
            out.push((conv_id.to_string(), transcript));
        }
    }
    out
}

pub fn ingest(base: &Path, db: &StatsDb) -> Result<usize, String> {
    let files = collect_transcripts(base);
    if files.is_empty() {
        return Ok(0);
    }
    let mut states = db.cc_file_states().map_err(|e| e.to_string())?;
    let mut inserted = 0;
    for (conv_id, path) in files {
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
        let parsed_state = state
            .as_ref()
            .and_then(|s| s.parse_context.as_deref())
            .and_then(|raw| serde_json::from_str::<GeminiFileState>(raw).ok())
            .filter(|s| s.v == GEMINI_STATE_VERSION);
        if let (Some(previous), Some(_)) = (state.as_ref(), parsed_state.as_ref()) {
            if previous.size == size && previous.mtime == mtime {
                continue;
            }
        }
        let (start_offset, initial_project) = match (state.as_ref(), parsed_state) {
            (Some(previous), Some(st))
                if size > previous.size
                    && previous.byte_offset >= 0
                    && previous.byte_offset <= previous.size =>
            {
                (previous.byte_offset as u64, st.project)
            }
            _ => (0, None),
        };
        let (rows, byte_offset, project) =
            parse_transcript_file(&path, &conv_id, start_offset, initial_project);
        if !rows.is_empty() {
            inserted += db.cc_upsert(&rows).map_err(|e| e.to_string())?;
        }
        let state_json = serde_json::to_string(&GeminiFileState {
            v: GEMINI_STATE_VERSION,
            project,
        })
        .ok();
        db.cc_set_file_state(&key, size, &mtime, byte_offset as i64, state_json.as_deref())
            .map_err(|e| e.to_string())?;
    }
    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pricing_by_gemini_family() {
        assert!((cost_for("gemini-4-carbon", 1_000_000, 1_000_000, 0) - 24.00).abs() < 1e-6);
        assert!((cost_for("gemini-4-neon-low", 1_000_000, 1_000_000, 0) - 18.00).abs() < 1e-6);
        assert!((cost_for("gemini-4-hydrogen", 1_000_000, 1_000_000, 0) - 9.00).abs() < 1e-6);
        assert!((cost_for("gemini-3.8-flash", 1_000_000, 1_000_000, 0) - 4.50).abs() < 1e-6);
        assert!(
            (cost_for("gemini-3.5-flash-lite", 1_000_000, 1_000_000, 0) - 2.80).abs() < 1e-6
        );
        assert!((cost_for("gemini-2.5-flash", 1_000_000, 1_000_000, 0) - 2.80).abs() < 1e-6);
        assert!(
            (cost_for("gemini-2.5-flash-lite", 1_000_000, 1_000_000, 0) - 0.50).abs() < 1e-6
        );
        assert!((cost_for("gemini-2.5-pro", 1_000_000, 1_000_000, 0) - 11.25).abs() < 1e-6);
        // cache read discount
        assert!((cost_for("gemini-4-neon-low", 0, 0, 1_000_000) - 0.15).abs() < 1e-6);
        assert!((cost_for("gemini-2.5-pro", 0, 0, 1_000_000) - 0.3125).abs() < 1e-6);
        // unknown model -> 0
        assert_eq!(cost_for("unknown-model", 1_000_000, 1_000_000, 0), 0.0);
    }

    #[test]
    fn parses_planner_response_and_ignores_other_types() {
        let mut proj = None;
        let user_line = r#"{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"2026-12-02T11:25:44Z","content":"hi"}"#;
        assert!(parse_transcript_line(user_line, "conv-1", &mut proj).is_none());

        let planner_line = r#"{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T11:25:56Z","model":"gemini-4-neon-low","input_tokens":2740,"cache_read_tokens":8369,"output_tokens":128,"tool_calls":[{"name":"run_command"},{"name":"run_command"},{"name":"read_file"}]}"#;
        let row = parse_transcript_line(planner_line, "conv-1", &mut proj).unwrap();
        assert_eq!(row.message_id, "agy:conv-1:3");
        assert_eq!(row.session_id.as_deref(), Some("agy:conv-1"));
        assert_eq!(row.model, "gemini-4-neon-low");
        assert_eq!(row.input, 2740);
        assert_eq!(row.cache_read, 8369);
        assert_eq!(row.output, 128);
        assert!(row.cost > 0.0);
        assert_eq!(
            row.tool_uses,
            vec![("read_file".to_string(), 1), ("run_command".to_string(), 2)]
        );
    }

    #[test]
    fn ingest_is_incremental_and_deduplicates() {
        use std::io::Write;
        let base = std::env::temp_dir().join(format!(
            "agy-gemini-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let log_dir = base
            .join("brain")
            .join("conv-abc")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&log_dir).unwrap();
        let path = log_dir.join("transcript.jsonl");
        let line1 = r#"{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-12-02T11:25:44Z","model":"gemini-4-neon-low","input_tokens":1000,"cache_read_tokens":0,"output_tokens":100}"#;
        std::fs::write(&path, format!("{line1}\n")).unwrap();

        let db = StatsDb::open(Path::new(":memory:")).unwrap();
        assert_eq!(ingest(&base, &db).unwrap(), 1);
        assert_eq!(ingest(&base, &db).unwrap(), 0);

        let line2 = r#"{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"2026-12-02T11:26:00Z","model":"gemini-2.5-pro","input_tokens":2000,"cache_read_tokens":500,"output_tokens":200}"#;
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, "{line2}").unwrap();
        drop(f);

        assert_eq!(ingest(&base, &db).unwrap(), 1);
        let _ = std::fs::remove_dir_all(&base);
    }
}
