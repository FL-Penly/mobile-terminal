use portable_pty::CommandBuilder;
use std::{
    fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tempfile::TempDir;

const WRAPPER: &str = r#"
unset TMUX TMUX_PANE
__ttyd_tty=$1
if [ -z "$__ttyd_tty" ]; then __ttyd_tty=$(tty); fi
printf '%s\n' "$__ttyd_tty" > "$2" 2>/dev/null
printf '\033]7337;%s\033\\' "$__ttyd_tty" 2>/dev/null
tmux_rt() {
    if [ -n "$RUST_TERMINAL_TMUX_SOCKET" ]; then command tmux -L "$RUST_TERMINAL_TMUX_SOCKET" "$@"; else command tmux "$@"; fi
}
if [ "$5" != no-server ] && { [ -n "$5" ] || tmux_rt has-session 2>/dev/null; }; then
    tmux_settings() {
        "$1" set -g window-size latest
        "$1" set -g history-limit 50000
        "$1" set -g extended-keys always
        "$1" set -g set-clipboard on
        "$1" set -g allow-passthrough on
        "$1" bind-key -n S-Enter send-keys -l $'\033[13;2u'
        "$1" unbind -T root MouseDrag1Pane
    }
    tmux_config_line() {
        # All arguments are fixed by tmux_settings, including the literal ESC in S-Enter.
        printf '"%s" ' "$@"
        printf '\n'
    }
    tmux_batch_settings() {
        # -F was introduced after stdin support. tmux 3.0 accepts -n but
        # treats '-' as a literal file in the current directory.
        # Parse the complete input first: one syntax error rejects the batch.
        tmux_settings tmux_config_line | tmux_rt source-file -Fn - >/dev/null 2>&1 || return 1
        # Runtime option failures can return nonzero even after later commands
        # ran. Replaying that batch would duplicate user hooks.
        tmux_settings tmux_config_line | tmux_rt source-file - 2>/dev/null
        return 0
    }
    if [ "$6" != batch ] || ! tmux_batch_settings; then
        tmux_settings tmux_rt 2>/dev/null
    fi
    case "$5" in
        '$'*) tmux_rt attach -t "$5" || tmux_rt attach ;;
        *) tmux_rt attach ;;
    esac
fi
"#;

const TMUX_FUNCTION: &str = r#"if [ -n "$RUST_TERMINAL_TMUX_SOCKET" ]; then
    tmux() { command tmux -L "$RUST_TERMINAL_TMUX_SOCKET" "$@"; }
fi
"#;

// An AppState serves one configured shell. Its connections can share immutable rc files.
#[derive(Clone, Default)]
pub(super) struct Startup(Arc<Mutex<Option<TempDir>>>);

impl Startup {
    fn rc_directory(&self, zsh: bool, cwd_file: &str, home: &Path) -> io::Result<PathBuf> {
        let mut state = self
            .0
            .lock()
            .map_err(|_| io::Error::other("shell startup lock unavailable"))?;
        if let Some(dir) = &*state {
            // A system temporary-file cleaner may have removed an idle rc file.
            if dir
                .path()
                .join(if zsh { ".zshrc" } else { ".bashrc" })
                .is_file()
            {
                return Ok(dir.path().to_owned());
            }
        }
        let dir = tempfile::Builder::new()
            .prefix("rust-terminal-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()?;
        let cwd = cwd_file.replace('\'', "'\\''");
        // The shared prompt hook remains visible to legacy callers. macOS also
        // keeps this shell's logical symlink spelling once per directory change.
        #[cfg(target_os = "macos")]
        let own_cwd = r#"if [ -n "${__ttyd_pwd_file:-}" ] && [ "$PWD" != "${__ttyd_last_pwd:-}" ]; then
    printf '%s\n' "$PWD" 2>/dev/null > "$__ttyd_pwd_file" && __ttyd_last_pwd=$PWD
fi"#;
        #[cfg(not(target_os = "macos"))]
        let own_cwd = "";
        #[cfg(target_os = "macos")]
        let hint_init = "if [ -n \"${__RT_PTY_CWD:-}\" ]; then __ttyd_pwd_file=$__RT_PTY_CWD; unset __RT_PTY_CWD; fi\n";
        #[cfg(not(target_os = "macos"))]
        let hint_init = "";
        let hook = format!(
            "{TMUX_FUNCTION}{hint_init}__ttyd_cwd_hook() {{ printf '%s\\n' \"$PWD\" > '{cwd}' 2>/dev/null\n{own_cwd}\n}}\n"
        );
        if zsh {
            for file in [".zshenv", ".zprofile", ".zlogin", ".zlogout"] {
                // A missing dotfile can appear after startup; the symlink then resolves.
                std::os::unix::fs::symlink(home.join(file), dir.path().join(file))?;
            }
            fs::write(dir.path().join(".zshrc"), format!(
                "ZDOTDIR=\"$HOME\" source \"$HOME/.zshrc\" 2>/dev/null\n{hook}precmd_functions+=(__ttyd_cwd_hook)\n"
            ))?;
        } else {
            fs::write(dir.path().join(".bashrc"), format!(
                "[ -f \"$HOME/.bashrc\" ] && source \"$HOME/.bashrc\"\n{hook}PROMPT_COMMAND=\"__ttyd_cwd_hook${{PROMPT_COMMAND:+;$PROMPT_COMMAND}}\"\n"
            ))?;
        }
        let path = dir.path().to_owned();
        *state = Some(dir);
        Ok(path)
    }

    #[cfg(target_os = "macos")]
    pub(super) fn prepare_cwd_hint(&self, cmd: &mut CommandBuilder) -> Option<TempDir> {
        cmd.env_remove("__RT_PTY_CWD");
        let root = self.0.lock().ok()?.as_ref()?.path().to_owned();
        let dir = tempfile::Builder::new()
            .prefix("cwd-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(root).ok()?;
        cmd.env("__RT_PTY_CWD", dir.path().join("cwd"));
        Some(dir)
    }

    pub(super) fn command(
        &self,
        shell: &str,
        tty: &str,
        tty_file: &str,
        cwd_file: &str,
        restore: &super::TmuxRestore,
        batch_settings: bool,
    ) -> io::Result<CommandBuilder> {
        let zsh = shell == "zsh" || shell.ends_with("/zsh");
        let bash = shell == "bash" || shell.ends_with("/bash");
        let mut dir = PathBuf::new();
        let (interpreter, enter) = if zsh || bash {
            let home = std::env::var_os("HOME").unwrap_or_else(|| "/root".into());
            dir = self.rc_directory(zsh, cwd_file, Path::new(&home))?;
            if zsh {
                ("/bin/zsh", "ZDOTDIR=\"$3\" exec \"$4\"".to_owned())
            } else {
                (
                    "/bin/bash",
                    "exec \"$4\" --rcfile \"$3/.bashrc\"".to_owned(),
                )
            }
        } else {
            ("/bin/sh", format!("set --\nexec {shell}"))
        };
        let mut cmd = CommandBuilder::new(interpreter);
        cmd.arg("-c");
        cmd.arg(format!("{WRAPPER}{enter}"));
        cmd.arg("rust-terminal");
        cmd.arg(tty);
        cmd.arg(tty_file);
        cmd.arg(dir);
        cmd.arg(shell);
        cmd.arg(restore.wrapper_arg());
        // Custom shells use /bin/sh, whose ANSI-C quoting varies by platform.
        cmd.arg(if batch_settings && (bash || zsh) {
            "batch"
        } else {
            ""
        });
        Ok(cmd)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn slave_name(master: &fs::File) -> String {
    use nix::libc;
    use std::{ffi::CStr, os::fd::AsRawFd};

    let mut name = [0u8; 128];
    // SAFETY: master remains open and name has the length passed to ptsname_r
    // or specified by the Darwin TIOCPTYGNAME ioctl (128 bytes).
    #[cfg(target_os = "linux")]
    let result =
        unsafe { libc::ptsname_r(master.as_raw_fd(), name.as_mut_ptr().cast(), name.len()) };
    #[cfg(target_os = "macos")]
    let result = unsafe {
        libc::ioctl(
            master.as_raw_fd(),
            libc::TIOCPTYGNAME as _,
            name.as_mut_ptr(),
        )
    };
    if result == 0 {
        if let Ok(path) = CStr::from_bytes_until_nul(&name) {
            return path.to_string_lossy().into_owned();
        }
    }
    String::new()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn slave_name(_: &fs::File) -> String {
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::{native_pty_system, PtySize};
    use std::io::Read;

    #[cfg(target_os = "macos")]
    #[test]
    fn logical_cwd_is_written_only_when_it_changes_and_shared_cwd_is_always_refreshed() {
        for (shell, rc) in [("/bin/bash", ".bashrc"), ("/bin/zsh", ".zshrc")] {
            let home = tempfile::tempdir().unwrap();
            let shared = home.path().join("shared pwd");
            let startup = Startup::default();
            let root = startup.rc_directory(rc == ".zshrc", shared.to_str().unwrap(), home.path()).unwrap();
            let mut command = CommandBuilder::new(shell);
            let hint = startup.prepare_cwd_hint(&mut command).unwrap();
            let script = r#"
                . "$1"
                __ttyd_cwd_hook
                [ -z "${__RT_PTY_CWD:-}" ] && [ -s "$2" ] || exit 2
                printf sentinel > "$2"
                printf stale > "$3"
                __ttyd_cwd_hook
                [ "$(cat "$2")" = sentinel ] && [ "$(cat "$3")" = "$PWD" ] || exit 3
                cd -- "$4" && __ttyd_cwd_hook
            "#;
            let alias = home.path().join("logical path'");
            std::os::unix::fs::symlink(home.path(), &alias).unwrap();
            let own = hint.path().join("cwd");
            let status = std::process::Command::new(shell)
                .args(["-c", script, "test"]).arg(root.join(rc)).arg(&own).arg(&shared).arg(&alias)
                .current_dir(home.path()).env("HOME", home.path()).env_remove("ZDOTDIR")
                .env_remove("BASH_ENV").env("__RT_PTY_CWD", &own)
                .status().unwrap();
            assert!(status.success());
            assert_eq!(fs::read_to_string(own).unwrap(), format!("{}\n", alias.display()));
            assert_eq!(fs::read_to_string(shared).unwrap(), format!("{}\n", alias.display()));
            // A removed/unwritable temporary root disables the optional hint.
            fs::remove_dir_all(&root).unwrap();
            assert!(startup.prepare_cwd_hint(&mut command).is_none());
        }
    }

    #[test]
    fn tmux_settings_fall_back_only_before_applying_the_batch() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("tmux");
        fs::write(
            &executable,
            r#"#!/bin/sh
case "$1 $2" in
    'source-file -Fn') /bin/cat > "$LOG/check"; [ "$SUPPORTED" = yes ] ;;
    'source-file -') /bin/cat > "$LOG/apply"; exit 1 ;;
    *) printf '%s\n' "$*" >> "$LOG/calls" ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        for (supported, mode, checked, applied) in [
            ("yes", "batch", true, true),
            ("no", "batch", true, false),
            ("yes", "", false, false),
        ] {
            let log = tempfile::tempdir().unwrap();
            let result = std::process::Command::new("/bin/bash")
                .args([
                    "-c",
                    WRAPPER,
                    "rt",
                    "/dev/test",
                    "/dev/null",
                    "rc",
                    "",
                    "default",
                    mode,
                ])
                .current_dir(dir.path())
                .env_remove("RUST_TERMINAL_TMUX_SOCKET")
                .env("PATH", dir.path())
                .env("LOG", log.path())
                .env("SUPPORTED", supported)
                .output()
                .unwrap();
            assert!(result.status.success());
            assert_eq!(log.path().join("check").exists(), checked);
            assert_eq!(log.path().join("apply").exists(), applied);
            let calls = fs::read_to_string(log.path().join("calls")).unwrap();
            if applied {
                let check = fs::read(log.path().join("check")).unwrap();
                assert_eq!(check, fs::read(log.path().join("apply")).unwrap());
                assert_eq!(check.iter().filter(|&&byte| byte == b'\n').count(), 7);
                assert!(check.windows(7).any(|s| s == b"\x1b[13;2u"));
                assert_eq!(calls, "attach\n");
            } else {
                assert_eq!(calls.lines().count(), 8);
                assert!(calls.starts_with("set -g window-size latest\n"));
                assert!(calls.ends_with("unbind -T root MouseDrag1Pane\nattach\n"));
            }
        }
    }

    #[test]
    fn saved_session_is_literal_and_a_vanished_target_falls_back_once() {
        let dir = tempfile::tempdir().unwrap();
        let tmux = dir.path().join("tmux");
        fs::write(
            &tmux,
            r#"#!/bin/sh
case "$1" in
  list-sessions|has-session) printf '%s\n' "unexpected:$1" >> "$LOG" ;;
  attach) printf '%s\n' "attach:$3" >> "$LOG"; [ -z "$3" ] || [ "$3" != "$VANISHED" ] ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&tmux, fs::Permissions::from_mode(0o700)).unwrap();
        let log = dir.path().join("log");
        for (saved, vanished, expected) in [
            ("$0", "", "attach:$5\n"),
            ("中文 space $(touch marker)", "", "attach:$9\n"),
            ("中文", "", "attach:\n"),
            ("*", "", "attach:\n"),
            ("$0:0.1", "", "attach:\n"),
            ("$0", "$5", "attach:$5\nattach:\n"),
        ] {
            fs::write(&log, "").unwrap();
            let restore = super::super::TmuxRestore::from_listing(
                saved,
                Ok("$5 $0|%\n$9 中文 space $(touch marker)|%\n".to_owned()),
            );
            let output = std::process::Command::new("/bin/sh")
                .args([
                    "-c",
                    WRAPPER,
                    "rust-terminal",
                    "/dev/test",
                    "/dev/null",
                    "",
                    "",
                    restore.wrapper_arg(),
                ])
                .current_dir(dir.path())
                .env_remove("RUST_TERMINAL_TMUX_SOCKET")
                .env("PATH", dir.path())
                .env("LOG", &log)
                .env("VANISHED", vanished)
                .output()
                .unwrap();
            assert_eq!(fs::read_to_string(&log).unwrap(), expected, "{saved}");
            assert!(output.status.success(), "{saved}");
            assert!(output.stderr.is_empty(), "{:?}", output.stderr);
        }
        assert!(!dir.path().join("marker").exists());
    }

    #[test]
    fn servers_own_separate_startup_files_and_share_them_across_connections() {
        let home = tempfile::tempdir().unwrap();
        let startup = Startup::default();
        let paths = std::thread::scope(|scope| {
            (0..8)
                .map(|_| {
                    scope.spawn(|| startup.rc_directory(true, "/tmp/cwd", home.path()).unwrap())
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|join| join.join().unwrap())
                .collect::<Vec<_>>()
        });
        let path = &paths[0];
        assert!(paths.iter().all(|p| p == path));
        assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o077, 0);
        let other = Startup::default();
        assert_ne!(
            &other
                .rc_directory(false, "/tmp/other", home.path())
                .unwrap(),
            path
        );
        fs::write(home.path().join(".zshenv"), "late dotfile").unwrap();
        assert_eq!(
            fs::read_to_string(path.join(".zshenv")).unwrap(),
            "late dotfile"
        );
        fs::remove_file(path.join(".zshrc")).unwrap();
        let recreated = startup.rc_directory(true, "/tmp/cwd", home.path()).unwrap();
        assert_ne!(&recreated, path);
        drop(startup);
        assert!(!recreated.exists());
    }

    #[test]
    fn real_interactive_shells_report_their_pty_and_run_the_users_prompt_hook() {
        for shell in ["bash", "zsh"] {
            if !Path::new("/bin").join(shell).exists() {
                continue;
            }
            let home = tempfile::tempdir().unwrap();
            let cwd = home.path().join("cwd file");
            let tty_file = home.path().join("tty file");
            let report =
                r#"printf '%s|%s|%s' "$-" "$(tty)" "${READ_ZSHENV:-bash}" > "$HOME/report""#;
            fs::write(
                home.path().join(".bashrc"),
                format!("__user_prompt() {{ {report}; }}\nPROMPT_COMMAND=__user_prompt\n"),
            )
            .unwrap();
            fs::write(home.path().join(".zshenv"), "export READ_ZSHENV=zsh\n").unwrap();
            fs::write(
                home.path().join(".zshrc"),
                format!("precmd() {{ {report}; }}\n"),
            )
            .unwrap();
            let startup = Startup::default();
            startup
                .rc_directory(shell == "zsh", cwd.to_str().unwrap(), home.path())
                .unwrap();
            let pair = native_pty_system().openpty(PtySize::default()).unwrap();
            let (mut master, _) = super::super::pty_io::files(pair.master.as_ref()).unwrap();
            let mut launch = startup
                .command(
                    shell,
                    &slave_name(&master),
                    tty_file.to_str().unwrap(),
                    cwd.to_str().unwrap(),
                    &super::super::TmuxRestore::Probe,
                    false,
                )
                .unwrap();
            launch.cwd(home.path());
            launch.env("HOME", home.path());
            launch.env_remove("ZDOTDIR");
            launch.env(
                "RUST_TERMINAL_TMUX_SOCKET",
                home.path().file_name().unwrap(),
            );
            let mut child = pair.slave.spawn_command(launch).unwrap();
            drop(pair.slave);
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            let report_path = home.path().join("report");
            let report = loop {
                if let Ok(text) = fs::read_to_string(&report_path) {
                    if text.ends_with(shell) && cwd.exists() {
                        break text;
                    }
                }
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    panic!("{shell} did not run its interactive prompt hooks");
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            };
            let mut output = Vec::new();
            let _ = master.read_to_end(&mut output);
            let _ = child.kill();
            let output = String::from_utf8_lossy(&output);
            let reported = fs::read_to_string(tty_file).unwrap();
            let reported = reported.trim();
            assert!(reported.starts_with("/dev/"));
            assert!(output.contains(&format!("\x1b]7337;{reported}\x1b\\")));
            let fields: Vec<_> = report.split('|').collect();
            assert!(fields[0].contains('i'));
            assert_eq!(fields[1], reported);
            assert_eq!(fields[2], shell);
            assert_eq!(
                Path::new(fs::read_to_string(cwd).unwrap().trim())
                    .canonicalize()
                    .unwrap(),
                home.path().canonicalize().unwrap()
            );
        }
    }
}
