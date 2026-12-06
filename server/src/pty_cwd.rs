use nix::fcntl::readlinkat;
use std::{
    fs::File,
    os::fd::AsRawFd,
    path::PathBuf,
    sync::{Arc, Mutex},
};

#[derive(Clone, Default)]
pub(super) struct Processes(Arc<Mutex<Vec<Arc<Process>>>>);

struct Process {
    directory: File,
    tty: Option<PathBuf>,
}

pub(super) struct Registration {
    processes: Processes,
    registered: Arc<Process>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.processes
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|process| !Arc::ptr_eq(process, &self.registered));
    }
}

impl Processes {
    // Only call for a child just created on the PTY slave. Holding the proc
    // directory open prevents a later reuse of its PID from redirecting reads.
    pub(super) fn register(&self, pid: u32) -> Option<Registration> {
        let directory = File::open(format!("/proc/{pid}")).ok()?;
        let tty = readlinkat(directory.as_raw_fd(), "fd/0")
            .ok()
            .map(PathBuf::from);
        let registered = Arc::new(Process { directory, tty });
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(registered.clone());
        Some(Registration {
            processes: self.clone(),
            registered,
        })
    }

    pub(super) fn cwd(&self, tty: Option<&str>, explicit_tty: bool) -> Option<String> {
        // Take references under the lock, then read procfs on the blocking worker.
        let processes = self.0.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(tty) = tty {
            let target = processes
                .iter()
                .find(|p| p.tty.as_deref() == Some(tty.as_ref()));
            let cwd = target.and_then(|p| p.cwd());
            if cwd.is_some() || explicit_tty {
                return cwd;
            }
        }
        processes.iter().find_map(|p| p.cwd())
    }
}

impl Process {
    fn cwd(&self) -> Option<String> {
        readlinkat(self.directory.as_raw_fd(), "cwd")
            .ok()
            .map(|cwd| cwd.to_string_lossy().into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::{native_pty_system, Child, CommandBuilder, PtySize};
    use std::{
        io::Write,
        path::Path,
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    struct Shell {
        child: Box<dyn Child + Send + Sync>,
        input: Box<dyn Write + Send>,
        tty: String,
    }

    impl Shell {
        fn new(cwd: &Path) -> Self {
            let pty = native_pty_system().openpty(PtySize::default()).unwrap();
            let mut command = CommandBuilder::new("/bin/sh");
            command.cwd(cwd);
            command.args(["-c", "IFS= read -r path && cd \"$path\" && exec sleep 30"]);
            let child = pty.slave.spawn_command(command).unwrap();
            let pid = child.process_id().unwrap();
            let tty = std::fs::read_link(format!("/proc/{pid}/fd/0")).unwrap();
            Self {
                child,
                input: pty.master.take_writer().unwrap(),
                tty: tty.to_string_lossy().into_owned(),
            }
        }

        fn register(&self, processes: &Processes) -> Registration {
            processes
                .register(self.child.process_id().unwrap())
                .unwrap()
        }
    }

    impl Drop for Shell {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    #[test]
    fn only_live_registered_shells_supply_a_directory() {
        let temp = tempfile::tempdir().unwrap();
        let first_dir = temp.path().join("one");
        let second_dir = temp.path().join("two");
        std::fs::create_dir(&first_dir).unwrap();
        std::fs::create_dir(&second_dir).unwrap();
        let first_path = first_dir.to_str().unwrap();
        let second_path = second_dir.to_str().unwrap();
        let processes = Processes::default();

        let mut git = Command::new("git")
            .args(["hash-object", "--stdin"])
            .current_dir(temp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let empty = processes.cwd(None, false);
        drop(git.stdin.take());
        assert!(git.wait().unwrap().success());
        assert_eq!(empty, None);

        let mut first = Shell::new(&first_dir);
        let a = first.register(&processes);
        let second = Shell::new(&second_dir);
        let b = second.register(&processes);
        assert_eq!(
            processes.cwd(Some(&first.tty), true).as_deref(),
            Some(first_path)
        );
        assert_eq!(
            processes.cwd(Some(&second.tty), true).as_deref(),
            Some(second_path)
        );
        assert_eq!(processes.cwd(Some("/dev/pts/missing"), true), None);
        assert_eq!(processes.cwd(None, false).as_deref(), Some(first_path));

        writeln!(first.input, "{second_path}").unwrap();
        let start = Instant::now();
        while processes.cwd(Some(&first.tty), true).as_deref() != Some(second_path) {
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "shell did not change directory"
            );
            thread::sleep(Duration::from_millis(5));
        }

        drop(b);
        assert_eq!(processes.cwd(Some(&second.tty), true), None);
        assert_eq!(
            processes.cwd(Some(&second.tty), false).as_deref(),
            Some(second_path)
        );
        drop(first);
        assert_eq!(processes.cwd(None, false), None);
        drop(a);
        assert_eq!(processes.cwd(None, false), None);
    }
}
