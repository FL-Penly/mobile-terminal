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
    tmux_rt set -g window-size latest 2>/dev/null
    tmux_rt set -g history-limit 50000 2>/dev/null
    tmux_rt set -g extended-keys always 2>/dev/null
    tmux_rt set -g set-clipboard on 2>/dev/null
    tmux_rt set -g allow-passthrough on 2>/dev/null
    tmux_rt bind-key -n S-Enter send-keys -l $'\033[13;2u' 2>/dev/null
    tmux_rt unbind -T root MouseDrag1Pane 2>/dev/null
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
        let hook = format!(
            "{TMUX_FUNCTION}__ttyd_cwd_hook() {{ printf '%s\\n' \"$PWD\" > '{cwd}' 2>/dev/null; }}\n"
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

    pub(super) fn command(
        &self,
        shell: &str,
        master: &fs::File,
        tty_file: &str,
        cwd_file: &str,
        restore: &super::TmuxRestore,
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
        let tty = slave_name(master);
        let mut cmd = CommandBuilder::new(interpreter);
        cmd.arg("-c");
        cmd.arg(format!("{WRAPPER}{enter}"));
        cmd.arg("rust-terminal");
        cmd.arg(tty);
        cmd.arg(tty_file);
        cmd.arg(dir);
        cmd.arg(shell);
        cmd.arg(restore.wrapper_arg());
        Ok(cmd)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn slave_name(master: &fs::File) -> String {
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
fn slave_name(_: &fs::File) -> String {
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::{native_pty_system, PtySize};
    use std::io::Read;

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
                Ok("$5 $0\n$9 中文 space $(touch marker)\n".to_owned()),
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
                    &master,
                    tty_file.to_str().unwrap(),
                    cwd.to_str().unwrap(),
                    &super::super::TmuxRestore::Probe,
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
