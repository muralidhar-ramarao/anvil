use ignore::WalkBuilder;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Ping,
    PtyExec {
        command: String,
        cwd: String,
        #[serde(default = "default_timeout_ms")]
        timeout_ms: u64,
        #[serde(default = "default_cols")]
        cols: u16,
        #[serde(default = "default_rows")]
        rows: u16,
        #[serde(default = "default_true")]
        strip_ansi: bool,
    },
    Grep {
        pattern: String,
        path: String,
        #[serde(default)]
        glob: Option<String>,
        #[serde(default)]
        ignore_case: bool,
        #[serde(default = "default_max_results")]
        max_results: usize,
    },
    Glob {
        pattern: String,
        cwd: String,
        #[serde(default = "default_max_results")]
        limit: usize,
    },
    HashRead {
        path: String,
        #[serde(default = "default_offset")]
        offset: usize,
        #[serde(default = "default_limit")]
        limit: usize,
    },
    Bm25Search {
        query: String,
        docs: Vec<Bm25Doc>,
        #[serde(default = "default_top_k")]
        top_k: usize,
    },
}

#[derive(Deserialize)]
struct Bm25Doc {
    id: String,
    text: String,
}

#[derive(Serialize)]
struct Bm25Hit {
    id: String,
    score: f64,
    snippet: String,
}

#[derive(Serialize)]
struct GrepHit {
    path: String,
    line: usize,
    text: String,
}

#[derive(Serialize)]
struct HashLine {
    line: usize,
    hash: String,
    text: String,
}

fn default_timeout_ms() -> u64 {
    60_000
}
fn default_cols() -> u16 {
    120
}
fn default_rows() -> u16 {
    36
}
fn default_true() -> bool {
    true
}
fn default_max_results() -> usize {
    200
}
fn default_offset() -> usize {
    1
}
fn default_limit() -> usize {
    400
}
fn default_top_k() -> usize {
    8
}

/// Deterministic 3-hex-char FNV-1a content hash matching the TS fallback identically.
pub fn line_hash(line: &str) -> String {
    let trimmed = line.trim_end_matches('\r');
    let mut hash: u32 = 0x811c9dc5;
    for byte in trimmed.as_bytes() {
        hash ^= *byte as u32;
        hash = hash.wrapping_mul(0x01000193);
    }
    format!("{:03x}", hash & 0xfff)
}

/// Strips ANSI CSI/OSC escape sequences while preserving tabs and newlines.
fn strip_ansi_codes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i < bytes.len() && bytes[i] == b'[' {
                // CSI sequence: ESC [ ... final byte 0x40..=0x7E
                i += 1;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            } else if i < bytes.len() && bytes[i] == b']' {
                // OSC sequence: ESC ] ... BEL or ST (ESC \)
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            } else if i < bytes.len() {
                i += 1;
            }
        } else if bytes[i] == b'\r' {
            // Normalize CRLF -> LF cleanly
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 1;
            } else {
                // Standalone carriage return from progress bars -> skip
                i += 1;
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn emit_json(val: &serde_json::Value) {
    let mut stdout = io::stdout().lock();
    let _ = serde_json::to_writer(&mut stdout, val);
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

#[cfg(unix)]
fn terminate_process_group(pid: u32) {
    unsafe {
        // Send SIGTERM to entire process group first, then SIGKILL fallback
        let pgid = -(pid as libc::pid_t);
        libc::kill(pgid, libc::SIGTERM);
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
    thread::sleep(Duration::from_millis(120));
    unsafe {
        let pgid = -(pid as libc::pid_t);
        libc::kill(pgid, libc::SIGKILL);
        libc::kill(pid as libc::pid_t, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
fn terminate_process_group(_pid: u32) {}

fn handle_pty_exec(
    command: String,
    cwd: String,
    timeout_ms: u64,
    cols: u16,
    rows: u16,
    strip_ansi: bool,
) {
    let pty_system = native_pty_system();
    let pair = match pty_system.openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }) {
        Ok(p) => p,
        Err(e) => {
            emit_json(&serde_json::json!({
                "type": "error",
                "error": format!("Failed to open PTY: {e}")
            }));
            return;
        }
    };

    #[cfg(windows)]
    let mut cmd = {
        let mut c = CommandBuilder::new("pwsh");
        c.args(["-NoLogo", "-NoProfile", "-Command", &command]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = CommandBuilder::new("bash");
        c.args(["-c", &command]);
        c
    };

    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("PAGER", "cat");
    cmd.env("CI", "true");

    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(c) => c,
        Err(e) => {
            emit_json(&serde_json::json!({
                "type": "error",
                "error": format!("Failed to spawn in PTY: {e}")
            }));
            return;
        }
    };
    let child_pid = child.process_id();
    // Drop slave fd in parent so EOF is observed cleanly when child exits
    drop(pair.slave);

    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            let _ = child.kill();
            emit_json(&serde_json::json!({
                "type": "error",
                "error": format!("Failed to clone PTY reader: {e}")
            }));
            return;
        }
    };

    let done_flag = Arc::new(AtomicBool::new(false));
    let timed_out_flag = Arc::new(AtomicBool::new(false));
    let aborted_flag = Arc::new(AtomicBool::new(false));

    // Watch stdin for abort signal (if parent writes "abort\n" or closes stdin)
    let abort_watcher_done = Arc::clone(&done_flag);
    let abort_watcher_flag = Arc::clone(&aborted_flag);
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut line = String::new();
        while !abort_watcher_done.load(Ordering::Relaxed) {
            line.clear();
            match stdin.read_line(&mut line) {
                Ok(0) => break, // EOF
                Ok(_) => {
                    if line.trim() == "abort" {
                        abort_watcher_flag.store(true, Ordering::SeqCst);
                        if let Some(pid) = child_pid {
                            terminate_process_group(pid);
                        }
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Reader thread streams PTY output chunks immediately
    let reader_handle = thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut all_output = String::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let raw = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let text = if strip_ansi {
                        strip_ansi_codes(&raw)
                    } else {
                        raw
                    };
                    if !text.is_empty() {
                        all_output.push_str(&text);
                        emit_json(&serde_json::json!({
                            "type": "chunk",
                            "data": text
                        }));
                    }
                }
                Err(_) => break,
            }
        }
        all_output
    });

    // Wait for child with timeout & abort supervision
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let exit_code: i32;
    loop {
        if aborted_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            if let Some(pid) = child_pid {
                terminate_process_group(pid);
            }
            exit_code = 130;
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.exit_code() as i32;
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out_flag.store(true, Ordering::SeqCst);
                    let _ = child.kill();
                    if let Some(pid) = child_pid {
                        terminate_process_group(pid);
                    }
                    exit_code = 124;
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                exit_code = 1;
                break;
            }
        }
    }

    done_flag.store(true, Ordering::SeqCst);
    // Drop master PTY so reader thread receives EOF promptly
    drop(pair.master);
    let output = reader_handle.join().unwrap_or_default();

    emit_json(&serde_json::json!({
        "type": "done",
        "exitCode": exit_code,
        "timedOut": timed_out_flag.load(Ordering::SeqCst),
        "aborted": aborted_flag.load(Ordering::SeqCst),
        "output": output
    }));
}

fn handle_grep(
    pattern: String,
    search_path: String,
    glob_filter: Option<String>,
    ignore_case: bool,
    max_results: usize,
) {
    let regex = match RegexBuilder::new(&pattern)
        .case_insensitive(ignore_case)
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            emit_json(&serde_json::json!({
                "ok": false,
                "error": format!("Invalid regex: {e}")
            }));
            return;
        }
    };

    let root = PathBuf::from(&search_path);
    let mut builder = WalkBuilder::new(&root);
    builder
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            name != ".git" && name != "node_modules" && name != "dist" && name != "target"
        });

    let glob_regex = glob_filter.as_deref().map(simple_glob_to_regex);
    let mut hits: Vec<GrepHit> = Vec::new();
    let mut truncated = false;

    for result in builder.build() {
        if hits.len() >= max_results {
            truncated = true;
            break;
        }
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let rel = path
            .strip_prefix(&root)
            .unwrap_or(path)
            .to_string_lossy()
            .into_owned();

        if let Some(ref gr) = glob_regex {
            let file_name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if !gr.is_match(&rel) && !gr.is_match(&file_name) {
                continue;
            }
        }

        let bytes = match fs::read(path) {
            Ok(b) => b,
            Err(_) => continue,
        };
        // Skip binary files
        if bytes.iter().take(4096).any(|&b| b == 0) {
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        for (idx, line) in content.lines().enumerate() {
            if regex.is_match(line) {
                hits.push(GrepHit {
                    path: rel.clone(),
                    line: idx + 1,
                    text: line.chars().take(300).collect(),
                });
                if hits.len() >= max_results {
                    truncated = true;
                    break;
                }
            }
        }
    }

    emit_json(&serde_json::json!({
        "ok": true,
        "hits": hits,
        "truncated": truncated
    }));
}

fn handle_glob(pattern: String, cwd: String, limit: usize) {
    let root = PathBuf::from(&cwd);
    let re = simple_glob_to_regex(&pattern);
    let mut builder = WalkBuilder::new(&root);
    builder
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            name != ".git" && name != "node_modules" && name != "dist" && name != "target"
        });

    let mut files: Vec<String> = Vec::new();
    for entry in builder.build().flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(&root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if re.is_match(&rel_str) {
                files.push(rel_str);
            }
        }
    }
    files.sort();
    let total = files.len();
    files.truncate(limit);

    emit_json(&serde_json::json!({
        "ok": true,
        "files": files,
        "total": total
    }));
}

fn handle_hash_read(file_path: String, offset: usize, limit: usize) {
    const MAX_READ_BYTES: u64 = 10 * 1024 * 1024;
    if let Ok(meta) = fs::metadata(&file_path) {
        if meta.len() > MAX_READ_BYTES {
            emit_json(&serde_json::json!({
                "ok": false,
                "error": format!("File exceeds 10 MB safety limit ({} bytes): {file_path}", meta.len())
            }));
            return;
        }
    }
    let bytes = match fs::read(&file_path) {
        Ok(b) => b,
        Err(e) => {
            emit_json(&serde_json::json!({
                "ok": false,
                "error": format!("Failed to read {file_path}: {e}")
            }));
            return;
        }
    };
    if bytes.iter().take(4096).any(|&b| b == 0) {
        emit_json(&serde_json::json!({
            "ok": true,
            "binary": true,
            "sizeBytes": bytes.len(),
            "lines": []
        }));
        return;
    }

    let strict_utf8 = std::str::from_utf8(&bytes).is_ok();
    let content = String::from_utf8_lossy(&bytes);
    let crlf = content.contains("\r\n");
    let all_lines: Vec<&str> = content.split('\n').collect();
    let total_lines = all_lines.len();
    let start_idx = offset.saturating_sub(1).min(total_lines);
    let end_idx = (start_idx + limit.clamp(1, 2000)).min(total_lines);

    let lines: Vec<HashLine> = all_lines[start_idx..end_idx]
        .iter()
        .enumerate()
        .map(|(i, raw)| {
            let clean = raw.trim_end_matches('\r');
            HashLine {
                line: start_idx + i + 1,
                hash: line_hash(clean),
                text: clean.to_string(),
            }
        })
        .collect();

    emit_json(&serde_json::json!({
        "ok": true,
        "binary": false,
        "strictUtf8": strict_utf8,
        "crlf": crlf,
        "totalLines": total_lines,
        "lines": lines
    }));
}

fn tokenize(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| s.len() >= 2)
        .map(|s| s.to_string())
        .collect()
}

fn handle_bm25_search(query: String, docs: Vec<Bm25Doc>, top_k: usize) {
    let q_terms: Vec<String> = tokenize(&query);
    if q_terms.is_empty() || docs.is_empty() {
        emit_json(&serde_json::json!({ "ok": true, "hits": [] }));
        return;
    }

    let n = docs.len() as f64;
    let tokenized_docs: Vec<Vec<String>> = docs.iter().map(|d| tokenize(&d.text)).collect();
    let avg_dl: f64 = tokenized_docs.iter().map(|t| t.len() as f64).sum::<f64>() / n.max(1.0);

    let mut df: HashMap<String, usize> = HashMap::new();
    for tokens in &tokenized_docs {
        let unique: HashSet<&String> = tokens.iter().collect();
        for term in unique {
            *df.entry(term.clone()).or_insert(0) += 1;
        }
    }

    let k1 = 1.5_f64;
    let b = 0.75_f64;
    let mut scored: Vec<(usize, f64)> = Vec::new();

    for (idx, tokens) in tokenized_docs.iter().enumerate() {
        let dl = tokens.len() as f64;
        if dl == 0.0 {
            continue;
        }
        let mut tf: HashMap<&str, usize> = HashMap::new();
        for tok in tokens {
            *tf.entry(tok.as_str()).or_insert(0) += 1;
        }

        let mut score = 0.0_f64;
        for term in &q_terms {
            let f = *tf.get(term.as_str()).unwrap_or(&0) as f64;
            if f == 0.0 {
                continue;
            }
            let doc_freq = *df.get(term).unwrap_or(&0) as f64;
            let idf = ((n - doc_freq + 0.5) / (doc_freq + 0.5) + 1.0).ln();
            let num = f * (k1 + 1.0);
            let den = f + k1 * (1.0 - b + b * (dl / avg_dl.max(1.0)));
            score += idf * (num / den);
        }

        if score > 0.0 {
            scored.push((idx, score));
        }
    }

    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(top_k);

    let hits: Vec<Bm25Hit> = scored
        .into_iter()
        .map(|(idx, score)| {
            let doc = &docs[idx];
            let snippet = extract_snippet(&doc.text, &q_terms, 420);
            Bm25Hit {
                id: doc.id.clone(),
                score: (score * 1000.0).round() / 1000.0,
                snippet,
            }
        })
        .collect();

    emit_json(&serde_json::json!({ "ok": true, "hits": hits }));
}

fn extract_snippet(text: &str, terms: &[String], max_chars: usize) -> String {
    let lower = text.to_lowercase();
    let mut best_pos = 0usize;
    for t in terms {
        if let Some(pos) = lower.find(t) {
            best_pos = pos;
            break;
        }
    }
    let start = best_pos.saturating_sub(80);
    // Walk to valid UTF-8 char boundary
    let mut safe_start = start;
    while safe_start > 0 && !text.is_char_boundary(safe_start) {
        safe_start -= 1;
    }
    let slice: String = text[safe_start..].chars().take(max_chars).collect();
    if safe_start > 0 {
        format!("...{slice}")
    } else {
        slice
    }
}

fn simple_glob_to_regex(glob: &str) -> regex::Regex {
    let mut re = String::from("^");
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    re.push_str(".*");
                    i += 2;
                    if i < chars.len() && chars[i] == '/' {
                        re.push_str("/?");
                        i += 1;
                    }
                    continue;
                } else {
                    re.push_str("[^/]*");
                }
            }
            '?' => re.push_str("[^/]"),
            '.' | '+' | '(' | ')' | '|' | '^' | '$' | '[' | ']' | '{' | '}' | '\\' => {
                re.push('\\');
                re.push(chars[i]);
            }
            c => re.push(c),
        }
        i += 1;
    }
    re.push('$');
    RegexBuilder::new(&re)
        .build()
        .unwrap_or_else(|_| regex::Regex::new(".*").unwrap())
}

fn main() {
    // Reads a single JSON request line from stdin (or first CLI arg `--req <json>`).
    let args: Vec<String> = std::env::args().collect();
    let input_json = if args.len() >= 3 && args[1] == "--req" {
        args[2].clone()
    } else {
        let stdin = io::stdin();
        let mut first_line = String::new();
        if stdin.lock().read_line(&mut first_line).is_err() || first_line.trim().is_empty() {
            emit_json(&serde_json::json!({
                "ok": false,
                "error": "Expected JSON request on stdin"
            }));
            std::process::exit(1);
        }
        first_line
    };

    let req: Request = match serde_json::from_str(&input_json) {
        Ok(r) => r,
        Err(e) => {
            emit_json(&serde_json::json!({
                "ok": false,
                "error": format!("Invalid request JSON: {e}")
            }));
            std::process::exit(1);
        }
    };

    match req {
        Request::Ping => {
            emit_json(&serde_json::json!({
                "ok": true,
                "name": "anvil-core",
                "version": env!("CARGO_PKG_VERSION"),
                "features": ["pty", "grep", "glob", "hash_read", "bm25"]
            }));
        }
        Request::PtyExec {
            command,
            cwd,
            timeout_ms,
            cols,
            rows,
            strip_ansi,
        } => handle_pty_exec(command, cwd, timeout_ms, cols, rows, strip_ansi),
        Request::Grep {
            pattern,
            path,
            glob,
            ignore_case,
            max_results,
        } => handle_grep(pattern, path, glob, ignore_case, max_results),
        Request::Glob {
            pattern,
            cwd,
            limit,
        } => handle_glob(pattern, cwd, limit),
        Request::HashRead {
            path,
            offset,
            limit,
        } => handle_hash_read(path, offset, limit),
        Request::Bm25Search { query, docs, top_k } => handle_bm25_search(query, docs, top_k),
    }
}
