use std::path::{Path, PathBuf};
use std::process::Command;

fn resolve_node() -> PathBuf {
    let mut cmd = Command::new("where");
    cmd.arg("node");
    no_window(&mut cmd);
    if let Ok(out) = cmd.output() {
        if out.status.success() {
            if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                let path = first.trim();
                if !path.is_empty() {
                    return PathBuf::from(path);
                }
            }
        }
    }
    PathBuf::from("node")
}

fn run_node(node: &Path, cli_path: &str, args: &[&str]) -> Result<std::process::Output, String> {
    let mut cmd = Command::new(node);
    cmd.arg(cli_path).args(args);
    no_window(&mut cmd);
    cmd.output()
        .map_err(|e| format!("failed to run node {cli_path}: {e}"))
}

pub fn agent_models(cli_path: &str, provider: &str) -> Result<serde_json::Value, String> {
    if !matches!(provider, "openai" | "anthropic") {
        return Err("unknown provider".into());
    }
    let out = run_node(&resolve_node(), cli_path, &["agents", "models", provider, "--json"])?;
    if !out.status.success() {
        return Err("model catalog unavailable".into());
    }
    serde_json::from_slice(&out.stdout).map_err(|_| "invalid model catalog".into())
}

pub fn select_agent_provider(cli_path: &str, selection: &str, file: &Path) -> Result<(), String> {
    if !matches!(selection, "claude" | "codex" | "both") {
        return Err("unknown provider selection".into());
    }
    let file = file.to_str().ok_or("invalid agents path")?;
    let out = run_node(
        &resolve_node(),
        cli_path,
        &["agents", "select-provider", selection, "--file", file],
    )?;
    if !out.status.success() {
        return Err(format!(
            "could not apply agent roles: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

pub fn run_corrections_publish(cli_path: &str) -> Result<(), String> {
    let node = resolve_node();
    let out = run_node(&node, cli_path, &["corrections", "publish", "--all"])?;
    if !out.status.success() {
        return Err(format!(
            "corrections publish failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

pub fn run_task_cost_publish(cli_path: &str) -> Result<(), String> {
    let node = resolve_node();
    let out = run_node(&node, cli_path, &["task-cost", "publish", "--all"])?;
    if !out.status.success() {
        return Err(format!(
            "task-cost publish failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn no_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn no_window(_cmd: &mut Command) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_selection_round_trip_uses_the_requested_profile() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cu-provider-{}-{stamp}", std::process::id()));
        let file = dir.join("agents.json");
        let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/cli.mjs");
        for (selection, provider) in [("codex", "openai"), ("claude", "anthropic")] {
            select_agent_provider(cli.to_str().unwrap(), selection, &file).unwrap();
            let config: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
            for duty in config["duties"].as_object().unwrap().values() {
                let candidates = duty["candidates"].as_array().unwrap();
                assert!(!candidates.is_empty());
                assert!(candidates.iter().all(|candidate| candidate["provider"] == provider));
            }
        }
        std::fs::write(&file, "{broken").unwrap();
        assert!(select_agent_provider(cli.to_str().unwrap(), "codex", &file).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
        assert!(select_agent_provider(cli.to_str().unwrap(), "invalid", &file).is_err());
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
