use serde::Serialize;
use std::{
    borrow::Cow,
    collections::HashMap,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

// q quotes both bytes of each separator, so neither marker can occur in a value.
pub(super) const FIELD_SEPARATOR: &str = "|=";
pub(super) const ROW_SUFFIX: &str = "|%";
pub(super) const ROW_SEPARATOR: &str = "|%\n";
const GIT_CACHE_TTL: Duration = Duration::from_secs(60);
const GIT_CACHE_CAPACITY: usize = 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TmuxSession {
    pub name: String,
    pub windows: u32,
    pub attached: bool,
    pub last_activity: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredSession {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub command: String,
    pub attached: bool,
    pub windows: u32,
    pub last_activity: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGroup {
    pub project_root: String,
    pub display_name: String,
    pub sessions: Vec<DiscoveredSession>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverySnapshot {
    #[serde(skip)]
    pub batch_settings: bool,
    pub sessions: Vec<TmuxSession>,
    pub scanned_at: u64,
    pub project_groups: Vec<ProjectGroup>,
    pub other_sessions: Vec<DiscoveredSession>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ActivePane {
    name: String,
    path: String,
    command: String,
    windows: u32,
    attached: bool,
    last_activity: u64,
}

#[derive(Clone, Debug)]
struct GitCacheEntry {
    root: Option<String>,
    inserted_at: Instant,
    last_used: Instant,
}

#[derive(Default)]
pub struct GitRootCache {
    entries: HashMap<String, GitCacheEntry>,
}

impl GitRootCache {
    fn resolve_with<F>(&mut self, path: &str, now: Instant, resolver: F) -> Option<String>
    where
        F: FnOnce(&str) -> Option<String>,
    {
        if let Some(entry) = self.entries.get_mut(path) {
            if now.duration_since(entry.inserted_at) < GIT_CACHE_TTL {
                entry.last_used = now;
                return entry.root.clone();
            }
        }

        let root = resolver(path);
        self.entries.insert(
            path.to_string(),
            GitCacheEntry {
                root: root.clone(),
                inserted_at: now,
                last_used: now,
            },
        );
        root
    }

    fn finish_scan(&mut self, now: Instant) {
        let excess = self.entries.len().saturating_sub(GIT_CACHE_CAPACITY);
        if excess == 0 {
            return;
        }
        // Every entry touched in this scan belongs to the live working set.
        // Keep it even when there are more active directories than idle slots.
        let mut idle: Vec<_> = self
            .entries
            .iter()
            .filter(|(_, e)| e.last_used != now)
            .map(|(path, e)| (e.last_used, path))
            .collect();
        if idle.is_empty() {
            return;
        }
        if idle.len() <= excess {
            self.entries.retain(|_, entry| entry.last_used == now);
        } else {
            idle.select_nth_unstable_by_key(excess, |(t, _)| *t);
            let victims: Vec<_> = idle[..excess]
                .iter()
                .map(|(_, path)| (*path).clone())
                .collect();
            for key in victims {
                self.entries.remove(&key);
            }
        }
        // A large transient fleet need not leave a permanently large hash table.
        let keep = self.entries.len().max(GIT_CACHE_CAPACITY);
        if self.entries.capacity() > keep.saturating_mul(4) {
            self.entries.shrink_to(keep);
        }
    }
}

pub fn scan(cache: &mut GitRootCache) -> Result<DiscoverySnapshot, String> {
    let socket = std::env::var("RUST_TERMINAL_TMUX_SOCKET").ok();
    scan_with_socket(cache, socket.as_deref())
}

fn scan_with_socket(
    cache: &mut GitRootCache,
    socket: Option<&str>,
) -> Result<DiscoverySnapshot, String> {
    let format = format!(
        "#{{version}}{s}#{{q:session_name}}{s}#{{window_active}}{s}#{{pane_active}}{s}#{{q:pane_current_path}}{s}#{{q:pane_current_command}}{s}#{{session_windows}}{s}#{{session_attached}}{s}#{{session_activity}}{ROW_SUFFIX}",
        s = FIELD_SEPARATOR
    );
    // Session formats resolve pane fields against each session's current window
    // and active pane, including when linked sessions select different windows.
    let output = tmux_output(socket, &["list-sessions", "-F", &format]).inspect_err(|_| {
        cache.finish_scan(Instant::now());
    })?;
    Ok(build_snapshot(
        &output,
        cache,
        Instant::now(),
        resolve_git_root,
    ))
}

fn tmux_output(socket: Option<&str>, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new("tmux");
    if let Some(socket) = socket.filter(|socket| !socket.is_empty()) {
        command.args(["-L", socket]);
    }
    let output = command
        .args(args)
        .output()
        .map_err(|error| error.to_string())?;
    super::command_text(output)
}

fn resolve_git_root(path: &str) -> Option<String> {
    let canonical_path = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let output = Command::new("git")
        .args([
            "-C",
            canonical_path.to_string_lossy().as_ref(),
            "rev-parse",
            "--show-toplevel",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let root = String::from_utf8_lossy(output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout));
    if root.is_empty() {
        return None;
    }
    Some(
        std::fs::canonicalize(root.as_ref())
            .unwrap_or_else(|_| PathBuf::from(root.as_ref()))
            .to_string_lossy()
            .to_string(),
    )
}

// tmux q quotes shell punctuation and every original backslash. Newer tmux
// frontends also vis-encode some control bytes *after* format expansion.
pub(super) fn unquote(value: &str) -> Option<Cow<'_, str>> {
    if !value.as_bytes().contains(&b'\\') {
        return Some(Cow::Borrowed(value));
    }
    let mut bytes = value.bytes();
    let mut out = Vec::with_capacity(value.len());
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            out.push(byte);
            continue;
        }
        let next = bytes.next()?;
        out.push(match next {
            b'a' => 7,
            b'b' => 8,
            b't' => 9,
            b'n' => 10,
            b'v' => 11,
            b'f' => 12,
            b'r' => 13,
            b'0'..=b'3' => {
                let b = bytes.next()?.checked_sub(b'0')?;
                let c = bytes.next()?.checked_sub(b'0')?;
                if b > 7 || c > 7 {
                    return None;
                }
                ((next - b'0') << 6) | (b << 3) | c
            }
            other => other,
        });
    }
    Some(Cow::Owned(
        String::from_utf8(out)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned()),
    ))
}

fn parse_active_panes(output: &str) -> Vec<ActivePane> {
    output
        .split_terminator(ROW_SEPARATOR)
        .filter_map(|line| {
            let (_, row) = line.split_once(FIELD_SEPARATOR)?;
            let fields: Vec<&str> = row.split(FIELD_SEPARATOR).collect();
            if fields.len() != 8 || fields[1] != "1" || fields[2] != "1" || fields[3].is_empty() {
                return None;
            }
            Some(ActivePane {
                name: unquote(fields[0])?.into_owned(),
                path: unquote(fields[3])?.into_owned(),
                command: unquote(fields[4])?.into_owned(),
                windows: fields[5].parse().ok()?,
                attached: fields[6].parse::<u32>().ok()? > 0,
                last_activity: fields[7].parse().ok()?,
            })
        })
        .collect()
}

fn build_snapshot<F>(
    output: &str,
    cache: &mut GitRootCache,
    now: Instant,
    mut resolver: F,
) -> DiscoverySnapshot
where
    F: FnMut(&str) -> Option<String>,
{
    // The server version is the same for every row. Unknown servers keep
    // the original startup sequence until a later scan identifies them.
    let batch_settings = output
        .split_once(FIELD_SEPARATOR)
        .and_then(|(version, _)| version.strip_prefix("3."))
        .and_then(|minor| minor.split(|c: char| !c.is_ascii_digit()).next())
        .and_then(|minor| minor.parse::<u32>().ok())
        .is_some_and(|minor| minor >= 2);
    let panes = parse_active_panes(output);
    let mut groups: HashMap<String, Vec<DiscoveredSession>> = HashMap::new();
    let mut other_sessions = Vec::new();
    let mut sessions = Vec::new();

    for pane in panes {
        sessions.push(TmuxSession {
            name: pane.name.clone(),
            windows: pane.windows,
            attached: pane.attached,
            last_activity: pane.last_activity,
        });
        let git_root = cache.resolve_with(&pane.path, now, |path| resolver(path));
        let relative_path = git_root
            .as_deref()
            .and_then(|root| Path::new(&pane.path).strip_prefix(root).ok())
            .map(|path| {
                if path.as_os_str().is_empty() {
                    ".".to_string()
                } else {
                    path.to_string_lossy().to_string()
                }
            })
            .unwrap_or_else(|| pane.path.clone());
        let session = DiscoveredSession {
            name: pane.name,
            path: pane.path,
            relative_path,
            command: pane.command,
            attached: pane.attached,
            windows: pane.windows,
            last_activity: pane.last_activity,
        };
        if let Some(root) = git_root {
            groups.entry(root).or_default().push(session);
        } else {
            other_sessions.push(session);
        }
    }

    cache.finish_scan(now);
    sessions.sort_by(|a, b| a.name.cmp(&b.name));
    other_sessions.sort_by(|a, b| a.name.cmp(&b.name));
    let mut project_groups: Vec<ProjectGroup> = groups
        .into_iter()
        .map(|(project_root, mut sessions)| {
            sessions.sort_by(|a, b| a.name.cmp(&b.name));
            let display_name = Path::new(&project_root)
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_else(|| project_root.clone());
            ProjectGroup {
                project_root,
                display_name,
                sessions,
            }
        })
        .collect();
    project_groups.sort_by(|a, b| a.project_root.cmp(&b.project_root));

    DiscoverySnapshot {
        batch_settings,
        sessions,
        scanned_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        project_groups,
        other_sessions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::process::Command;
    use tempfile::TempDir;

    fn row(fields: [&str; 8]) -> String {
        format!(
            "3.5a{FIELD_SEPARATOR}{}{ROW_SEPARATOR}",
            fields.join(FIELD_SEPARATOR)
        )
    }

    #[test]
    fn startup_batch_hint_requires_a_known_server_with_stdin_format_support() {
        for (version, expected) in [
            ("2.9a", false),
            ("3.0a", false),
            ("3.1c", false),
            ("3.2", true),
            ("3.10a", true),
            ("unknown", false),
            ("", false),
        ] {
            let row = row(["session", "1", "1", "/tmp", "bash", "1", "0", "1"])
                .replacen("3.5a", version, 1);
            let snapshot =
                build_snapshot(&row, &mut GitRootCache::default(), Instant::now(), |_| None);
            assert_eq!(snapshot.batch_settings, expected, "{version}");
            assert_eq!(snapshot.sessions.len(), 1);
        }
    }

    #[test]
    fn parses_only_active_window_and_pane_with_unicode_and_spaces() {
        let output = [
            row(["会话 one", "0", "1", "/tmp/old", "zsh", "2", "0", "10"]),
            row(["会话 one", "1", "0", "/tmp/other", "vim", "2", "0", "10"]),
            row(["会话 one", "1", "1", "/tmp/a b", "codex", "2", "1", "11"]),
            "malformed".to_string(),
        ]
        .concat();
        let panes = parse_active_panes(&output);
        assert_eq!(panes.len(), 1);
        assert_eq!(panes[0].name, "会话 one");
        assert_eq!(panes[0].path, "/tmp/a b");
        assert_eq!(panes[0].command, "codex");
    }

    #[test]
    fn skips_missing_or_invalid_fields() {
        let output = [
            row(["bad", "1", "1", "", "zsh", "1", "0", "1"]),
            row(["bad", "1", "1", "/tmp", "zsh", "x", "0", "1"]),
            row(["good", "1", "1", "/tmp", "zsh", "1", "0", "1"]),
        ]
        .concat();
        assert_eq!(parse_active_panes(&output).len(), 1);
    }

    #[test]
    fn groups_subdirectories_and_keeps_same_named_roots_separate() {
        let output = [
            row(["a", "1", "1", "/work/one/src", "zsh", "1", "0", "1"]),
            row(["b", "1", "1", "/work/one/web", "node", "1", "0", "2"]),
            row(["c", "1", "1", "/other/one", "vim", "1", "0", "3"]),
            row(["d", "1", "1", "/tmp", "bash", "1", "0", "4"]),
        ]
        .concat();
        let mut cache = GitRootCache::default();
        let snapshot = build_snapshot(&output, &mut cache, Instant::now(), |path| {
            if path.starts_with("/work/one") {
                Some("/work/one".to_string())
            } else if path.starts_with("/other/one") {
                Some("/other/one".to_string())
            } else {
                None
            }
        });
        assert_eq!(snapshot.project_groups.len(), 2);
        assert_eq!(snapshot.project_groups[1].sessions[0].relative_path, "src");
        assert_eq!(snapshot.other_sessions[0].name, "d");
    }

    #[test]
    fn path_change_moves_session_between_snapshots() {
        let mut cache = GitRootCache::default();
        let first = build_snapshot(
            &row(["s", "1", "1", "/a/sub", "zsh", "1", "0", "1"]),
            &mut cache,
            Instant::now(),
            |_| Some("/a".to_string()),
        );
        let second = build_snapshot(
            &row(["s", "1", "1", "/b/sub", "zsh", "1", "0", "2"]),
            &mut cache,
            Instant::now(),
            |_| Some("/b".to_string()),
        );
        assert_eq!(first.project_groups[0].project_root, "/a");
        assert_eq!(second.project_groups[0].project_root, "/b");
        assert_ne!(first, second);
    }

    #[test]
    fn cache_covers_positive_negative_and_ttl_expiry() {
        let mut cache = GitRootCache::default();
        let calls = Cell::new(0);
        let now = Instant::now();
        let resolve = |_: &str| {
            calls.set(calls.get() + 1);
            Some("/repo".to_string())
        };
        assert_eq!(
            cache.resolve_with("/repo/a", now, resolve),
            Some("/repo".to_string())
        );
        assert_eq!(
            cache.resolve_with("/repo/a", now + Duration::from_secs(59), resolve),
            Some("/repo".to_string())
        );
        assert_eq!(
            cache.resolve_with("/repo/a", now + Duration::from_secs(61), resolve),
            Some("/repo".to_string())
        );
        assert_eq!(calls.get(), 2);

        let negative_calls = Cell::new(0);
        assert_eq!(
            cache.resolve_with("/none", now, |_| {
                negative_calls.set(negative_calls.get() + 1);
                None
            }),
            None
        );
        assert_eq!(
            cache.resolve_with("/none", now, |_| {
                negative_calls.set(negative_calls.get() + 1);
                None
            }),
            None
        );
        assert_eq!(negative_calls.get(), 1);
    }

    #[test]
    fn cache_evicts_oldest_over_capacity() {
        let mut cache = GitRootCache::default();
        let now = Instant::now();
        for index in 0..=GIT_CACHE_CAPACITY {
            let path = format!("/repo/{index}");
            cache.resolve_with(&path, now + Duration::from_millis(index as u64), |_| None);
        }
        cache.finish_scan(now + Duration::from_millis(GIT_CACHE_CAPACITY as u64));
        assert_eq!(cache.entries.len(), GIT_CACHE_CAPACITY);
        assert!(!cache.entries.contains_key("/repo/0"));
    }

    #[test]
    fn scan_retains_large_live_working_set_and_releases_idle_entries() {
        let mut cache = GitRootCache::default();
        let now = Instant::now();
        let later = now + Duration::from_secs(1);
        let limit = GIT_CACHE_CAPACITY + 8;
        for i in 0..limit {
            cache.resolve_with(&i.to_string(), now, |_| None);
        }
        cache.finish_scan(now);
        for i in 0..limit {
            cache.resolve_with(&i.to_string(), later, |_| panic!("evicted live path"));
        }
        cache.finish_scan(later);
        let next = later + Duration::from_secs(1);
        cache.resolve_with("0", next, |_| panic!("evicted live path"));
        cache.finish_scan(next);
        assert_eq!(cache.entries.len(), GIT_CACHE_CAPACITY);
        assert!(cache.entries.contains_key("0"));
    }

    #[test]
    fn parses_quoted_spaces_backslashes_newlines_and_tmux_control_escapes() {
        let first = row([r"a\|\=", "1", "1", "a\n|b\\\\r", "cmd", "2", "0", "1"]);
        let second = row([
            "name",
            "1",
            "1",
            r"/a\r\037\ space",
            r"cmd\|\%",
            "1",
            "1",
            "2",
        ]);
        let panes = parse_active_panes(&(first + &second));
        assert_eq!(panes.len(), 2);
        assert_eq!(panes[0].name, "a|=");
        assert_eq!(panes[0].path, "a\n|b\\r");
        assert_eq!(panes[1].path, "/a\r\x1f space");
        assert_eq!(panes[1].command, "cmd|%");
    }

    struct IsolatedTmux {
        socket: String,
        temp_dir: TempDir,
    }

    impl IsolatedTmux {
        fn new() -> Self {
            Self {
                socket: format!("rust-terminal-test-{}", std::process::id()),
                temp_dir: tempfile::tempdir().unwrap(),
            }
        }

        fn tmux(&self, args: &[&str]) -> String {
            let output = Command::new("tmux")
                .args(["-L", &self.socket, "-f", "/dev/null"])
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "tmux {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).to_string()
        }

        fn repo(&self, name: &str) -> PathBuf {
            let path = self.temp_dir.path().join(name);
            std::fs::create_dir_all(&path).unwrap();
            let output = Command::new("git")
                .args(["init", path.to_string_lossy().as_ref()])
                .output()
                .unwrap();
            assert!(output.status.success());
            std::fs::canonicalize(path).unwrap()
        }
    }

    impl Drop for IsolatedTmux {
        fn drop(&mut self) {
            let _ = Command::new("tmux")
                .args(["-L", &self.socket, "kill-server"])
                .output();
        }
    }

    #[test]
    fn isolated_tmux_discovers_moves_switches_windows_and_removes_sessions() {
        let isolated = IsolatedTmux::new();
        let repo_a = isolated.repo("repo-a");
        let repo_b = isolated.repo("repo-b");
        let subdir = repo_a.join("src child");
        std::fs::create_dir_all(&subdir).unwrap();
        isolated.tmux(&[
            "new-session",
            "-d",
            "-s",
            "任意 session",
            "-c",
            subdir.to_string_lossy().as_ref(),
            "/bin/sh",
        ]);
        isolated.tmux(&[
            "new-session",
            "-d",
            "-s",
            "second",
            "-c",
            repo_b.to_string_lossy().as_ref(),
            "/bin/sh",
        ]);

        let mut cache = GitRootCache::default();
        let first = scan_with_socket(&mut cache, Some(&isolated.socket)).unwrap();
        assert_eq!(first.sessions.len(), 2);
        let group_a = first
            .project_groups
            .iter()
            .find(|group| group.project_root == repo_a.to_string_lossy())
            .unwrap();
        assert_eq!(group_a.sessions[0].name, "任意 session");
        assert_eq!(group_a.sessions[0].relative_path, "src child");

        isolated.tmux(&[
            "send-keys",
            "-t",
            "任意 session",
            &format!("cd {}", shell_escape_path(&repo_b)),
            "Enter",
        ]);
        std::thread::sleep(Duration::from_millis(150));
        let moved = scan_with_socket(&mut cache, Some(&isolated.socket)).unwrap();
        assert!(moved
            .project_groups
            .iter()
            .all(|group| group.project_root != repo_a.to_string_lossy()));
        assert_eq!(
            moved
                .project_groups
                .iter()
                .find(|group| group.project_root == repo_b.to_string_lossy())
                .unwrap()
                .sessions
                .len(),
            2
        );

        isolated.tmux(&[
            "new-window",
            "-d",
            "-t",
            "任意 session",
            "-c",
            repo_a.to_string_lossy().as_ref(),
        ]);
        isolated.tmux(&["select-window", "-t", "任意 session:1"]);
        let switched_window =
            scan_with_socket(&mut GitRootCache::default(), Some(&isolated.socket)).unwrap();
        assert_eq!(
            switched_window
                .project_groups
                .iter()
                .find(|group| group.project_root == repo_a.to_string_lossy())
                .unwrap()
                .sessions[0]
                .name,
            "任意 session"
        );

        // Linked sessions share the same windows but may select different ones.
        isolated.tmux(&["new-session", "-d", "-s", "linked", "-t", "任意 session"]);
        isolated.tmux(&["select-window", "-t", "linked:0"]);
        let linked = scan_with_socket(&mut cache, Some(&isolated.socket)).unwrap();
        for (root, name) in [(&repo_a, "任意 session"), (&repo_b, "linked")] {
            assert!(linked.project_groups.iter().any(|group| group.project_root == root.to_string_lossy()
                && group.sessions.iter().any(|session| session.name == name)));
        }

        isolated.tmux(&["kill-session", "-t", "任意 session"]);
        let killed = scan_with_socket(&mut cache, Some(&isolated.socket)).unwrap();
        assert!(killed
            .sessions
            .iter()
            .all(|session| session.name != "任意 session"));
    }

    #[test]
    fn nonexistent_tmux_socket_returns_error_without_panicking() {
        let result = scan_with_socket(
            &mut GitRootCache::default(),
            Some("rust-terminal-missing-socket"),
        );
        assert!(result.is_err());
    }

    #[test]
    fn resolves_nested_repositories_worktrees_and_invalid_paths() {
        let temp = tempfile::tempdir().unwrap();
        let repo = temp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        run_git(&["init", repo.to_string_lossy().as_ref()]);
        run_git(&[
            "-C",
            repo.to_string_lossy().as_ref(),
            "config",
            "user.email",
            "test@example.com",
        ]);
        run_git(&[
            "-C",
            repo.to_string_lossy().as_ref(),
            "config",
            "user.name",
            "Test",
        ]);
        std::fs::write(repo.join("README"), "test").unwrap();
        run_git(&["-C", repo.to_string_lossy().as_ref(), "add", "README"]);
        run_git(&[
            "-C",
            repo.to_string_lossy().as_ref(),
            "commit",
            "-m",
            "initial",
        ]);

        let nested = repo.join("vendor/nested");
        std::fs::create_dir_all(&nested).unwrap();
        run_git(&["init", nested.to_string_lossy().as_ref()]);
        let worktree = temp.path().join("worktree ends in whitespace \n");
        run_git(&[
            "-C",
            repo.to_string_lossy().as_ref(),
            "worktree",
            "add",
            "-b",
            "test-worktree",
            worktree.to_string_lossy().as_ref(),
        ]);

        assert_eq!(
            resolve_git_root(repo.join("src").to_string_lossy().as_ref()),
            None
        );
        std::fs::create_dir_all(repo.join("src")).unwrap();
        assert_eq!(
            resolve_git_root(repo.join("src").to_string_lossy().as_ref()),
            Some(
                std::fs::canonicalize(&repo)
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            )
        );
        assert_eq!(
            resolve_git_root(nested.to_string_lossy().as_ref()),
            Some(
                std::fs::canonicalize(&nested)
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            )
        );
        assert_eq!(
            resolve_git_root(worktree.to_string_lossy().as_ref()),
            Some(
                std::fs::canonicalize(&worktree)
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            )
        );
        assert_eq!(
            resolve_git_root(temp.path().join("not-git").to_string_lossy().as_ref()),
            None
        );
    }

    fn run_git(args: &[&str]) {
        let output = Command::new("git").args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn shell_escape_path(path: &Path) -> String {
        format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
    }
}
