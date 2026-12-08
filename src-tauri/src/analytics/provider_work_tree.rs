use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::work_tree::{brief_input, WorkToolCall, WorkTree, WorkTurn};
use super::{gemini, glm};

pub fn build_provider_work_tree(path: &Path, session: &str) -> Result<WorkTree, String> {
    build_provider_work_tree_files(&[path.to_path_buf()], session)
}

pub fn build_provider_work_tree_files(
    paths: &[PathBuf],
    session: &str,
) -> Result<WorkTree, String> {
    let path = paths.first().ok_or("no transcript files")?;
    let mut turns = Vec::new();
    let mut positions = HashMap::new();
    for path in paths {
        let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
        for line in BufReader::new(file).lines() {
            let line = line.map_err(|e| format!("{}: {e}", path.display()))?;
            let Ok(record) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let turn = if let Some(id) = session.strip_prefix("zcode:") {
                zcode_turn(&record, id)
            } else if session.starts_with("agy:") {
                gemini_turn(&record)
            } else {
                return Err(format!("unsupported transcript session: {session}"));
            };
            if let Some(turn) = turn {
                if let Some(&position) = positions.get(&turn.id) {
                    turns[position] = turn;
                } else {
                    positions.insert(turn.id.clone(), turns.len());
                    turns.push(turn);
                }
            }
        }
    }
    turns.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    Ok(WorkTree {
        session_id: Some(session.to_string()),
        transcript_path: path.to_string_lossy().to_string(),
        started_at: turns.first().map(|turn| turn.timestamp.clone()),
        ended_at: turns.last().map(|turn| turn.timestamp.clone()),
        input_tokens: turns.iter().map(|turn| turn.input_tokens).sum(),
        output_tokens: turns.iter().map(|turn| turn.output_tokens).sum(),
        cache_creation_tokens: turns.iter().map(|turn| turn.cache_creation_tokens).sum(),
        cache_read_tokens: turns.iter().map(|turn| turn.cache_read_tokens).sum(),
        cost: turns.iter().map(|turn| turn.cost).sum(),
        turns,
        agent_type: None,
        fork: false,
        compacted: false,
        compaction_at: Vec::new(),
    })
}

fn count(record: &Value, key: &str) -> i64 {
    record.get(key).and_then(Value::as_i64).unwrap_or(0).max(0)
}

fn calls(value: Option<&Value>, turn_id: &str) -> Vec<WorkToolCall> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(index, call)| {
            let name = call
                .get("toolName")
                .or_else(|| call.get("name"))?
                .as_str()?;
            let id = call
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{turn_id}:tool:{index}"));
            let input = call
                .get("input")
                .or_else(|| call.get("args"))
                .cloned()
                .unwrap_or(Value::Null);
            let input = input
                .as_str()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .unwrap_or(input);
            let summary = brief_input(&input);
            let summary = if summary.is_null() {
                input
                    .get("CommandLine")
                    .or_else(|| input.get("Path"))
                    .map(brief_input)
                    .unwrap_or(Value::Null)
            } else {
                summary
            };
            Some(WorkToolCall {
                id,
                name: name.to_string(),
                input: summary,
                result: None,
                subagent: None,
            })
        })
        .collect()
}

fn zcode_turn(record: &Value, session: &str) -> Option<WorkTurn> {
    if record.get("sessionId")?.as_str()? != session {
        return None;
    }
    let response = record.get("response")?;
    let timestamp = record
        .get("completedAt")
        .and_then(Value::as_str)
        .or_else(|| record.get("startedAt").and_then(Value::as_str))?;
    let model = record
        .pointer("/model/modelId")
        .or_else(|| response.get("modelId"))?
        .as_str()?;
    let id = record.get("requestId")?.as_str()?.to_string();
    let usage = response.get("usage").unwrap_or(&Value::Null);
    let cache_read_tokens = count(usage, "cacheReadTokens");
    let input_tokens = count(usage, "inputTokens")
        .saturating_sub(cache_read_tokens)
        .max(0);
    let output_tokens = count(usage, "outputTokens");
    let cache_creation_tokens = count(usage, "cacheWriteTokens");
    Some(WorkTurn {
        calls: calls(response.get("toolCalls"), &id),
        id,
        parent_uuid: None,
        timestamp: timestamp.to_string(),
        model: model.to_string(),
        input_tokens,
        output_tokens,
        cache_creation_tokens,
        cache_read_tokens,
        cost: glm::cost_for(
            model,
            input_tokens,
            output_tokens,
            cache_creation_tokens,
            cache_read_tokens,
        ),
    })
}

fn gemini_turn(record: &Value) -> Option<WorkTurn> {
    if record.get("type")?.as_str()? != "PLANNER_RESPONSE" {
        return None;
    }
    let timestamp = record.get("created_at")?.as_str()?;
    let model = record.get("model")?.as_str()?;
    let id = record.get("step_index")?.as_i64()?.to_string();
    let input_tokens = count(record, "input_tokens");
    let output_tokens = count(record, "output_tokens");
    let cache_read_tokens = count(record, "cache_read_tokens");
    Some(WorkTurn {
        calls: calls(record.get("tool_calls"), &id),
        id,
        parent_uuid: None,
        timestamp: timestamp.to_string(),
        model: model.to_string(),
        input_tokens,
        output_tokens,
        cache_creation_tokens: 0,
        cache_read_tokens,
        cost: gemini::cost_for(model, input_tokens, output_tokens, cache_read_tokens),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn zcode_parses_usage_tools_and_filters_sessions() {
        let record = json!({
            "sessionId": "sess_test", "requestId": "req-1",
            "startedAt": "2026-01-01T00:00:01Z",
            "completedAt": "2026-01-01T00:00:02Z",
            "model": {"modelId": "GLM-5.4"},
            "response": {
                "usage": {"inputTokens": 1000, "outputTokens": 40, "cacheReadTokens": 800, "cacheWriteTokens": 5},
                "toolCalls": [{"id": "call-1", "name": "shell", "input": {"command": "cargo check"}}]
            }
        });
        let turn = zcode_turn(&record, "sess_test").unwrap();
        assert_eq!(turn.timestamp, "2026-01-01T00:00:02Z");
        assert_eq!(turn.model, "GLM-5.4");
        assert_eq!(turn.input_tokens, 200);
        assert_eq!(turn.output_tokens, 40);
        assert_eq!(turn.cache_read_tokens, 800);
        assert_eq!(turn.cache_creation_tokens, 5);
        assert_eq!(turn.cost, glm::cost_for("GLM-5.4", 200, 40, 5, 800));
        assert_eq!(turn.calls[0].id, "call-1");
        assert_eq!(turn.calls[0].name, "shell");
        assert_eq!(turn.calls[0].input, json!("cargo check"));
        assert!(zcode_turn(&record, "another").is_none());
    }

    #[test]
    fn gemini_parses_planner_usage_and_tools_without_double_subtracting_cache() {
        let record = json!({
            "type": "PLANNER_RESPONSE", "step_index": 2,
            "created_at": "2026-01-01T00:00:01Z", "model": "gemini-2.5-pro",
            "input_tokens": 200, "cache_read_tokens": 800, "output_tokens": 40,
            "tool_calls": [{"name": "run_command", "args": "{\"CommandLine\":\"cargo test\"}"}, {"name": "edit_file", "args": {"Path": "test.rs"}}]
        });
        let turn = gemini_turn(&record).unwrap();
        assert_eq!(turn.id, "2");
        assert_eq!(turn.timestamp, "2026-01-01T00:00:01Z");
        assert_eq!(turn.input_tokens, 200);
        assert_eq!(turn.cache_read_tokens, 800);
        assert_eq!(turn.output_tokens, 40);
        assert_eq!(turn.cost, gemini::cost_for("gemini-2.5-pro", 200, 40, 800));
        assert_eq!(turn.calls[0].id, "2:tool:0");
        assert_eq!(turn.calls[0].name, "run_command");
        assert_eq!(turn.calls[0].input, json!("cargo test"));
        assert_eq!(turn.calls[1].input, json!("test.rs"));
        assert!(gemini_turn(&json!({"type": "USER_INPUT"})).is_none());
    }

    #[test]
    fn provider_tree_tolerates_partial_lines_and_deduplicates_turns() {
        let path = std::env::temp_dir().join("provider-work-tree-dedup.jsonl");
        let raw = concat!(
            "not json\n",
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-01-01T00:00:01Z","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":10}"#,
            "\n",
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-01-01T00:00:01Z","model":"gemini-2.5-pro","input_tokens":200,"output_tokens":20}"#,
            "\n",
            r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-01-01T00:00:02Z","model":"gemini-2.5-pro","tool_calls":[{"name":"read_file","args":{"path":"test.rs"}}]}"#,
            "\n",
            "{\"type\":"
        );
        std::fs::write(&path, raw).unwrap();
        let tree = build_provider_work_tree(&path, "agy:test").unwrap();
        assert_eq!(tree.session_id.as_deref(), Some("agy:test"));
        assert_eq!(tree.turns.len(), 2);
        assert_eq!(tree.input_tokens, 200);
        assert_eq!(tree.output_tokens, 20);
        assert_eq!(tree.turns[1].calls.len(), 1);
        assert_eq!(tree.started_at.as_deref(), Some("2026-01-01T00:00:01Z"));
        assert_eq!(tree.ended_at.as_deref(), Some("2026-01-01T00:00:02Z"));
        std::fs::remove_file(path).unwrap();
    }
}
