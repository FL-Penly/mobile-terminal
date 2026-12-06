use nix::libc;
use std::{
    ffi::CStr,
    fs,
    mem::{size_of, size_of_val, MaybeUninit},
    os::unix::fs::MetadataExt,
    path::PathBuf,
};
use tempfile::TempDir;

/// macOS exposes process snapshots by PID. Check the direct child's recorded
/// creation time on either side of the vnode lookup, including across exec.
pub(super) struct ChildCwd {
    pid: u32,
    start: (u64, u64),
    hint: Option<TempDir>,
}

impl ChildCwd {
    pub(super) fn new(pid: u32, hint: Option<TempDir>) -> Option<Self> {
        Some(Self {
            pid,
            start: start_time(pid)?,
            hint,
        })
    }

    pub(super) fn cwd(&self) -> Option<String> {
        if start_time(self.pid)? != self.start {
            return None;
        }
        // SAFETY: this Darwin flavor returns exactly proc_vnodepathinfo.
        let vnode: libc::proc_vnodepathinfo =
            unsafe { proc_info(self.pid, libc::PROC_PIDVNODEPATHINFO)? };
        if start_time(self.pid)? != self.start {
            return None;
        }
        let raw = &vnode.pvi_cdir.vip_path;
        // libc represents the kernel's char[MAXPATHLEN] as contiguous 32-byte arrays.
        // SAFETY: raw is initialized and the slice stays within its byte length.
        let bytes =
            unsafe { std::slice::from_raw_parts(raw.as_ptr().cast::<u8>(), size_of_val(raw)) };
        let path = CStr::from_bytes_until_nul(bytes).ok()?.to_string_lossy();
        if path.is_empty() {
            return None;
        }
        if let Some(raw) = self
            .hint
            .as_ref()
            .and_then(|dir| fs::read_to_string(dir.path().join("cwd")).ok())
        {
            if let Some(logical) = raw.strip_suffix('\n') {
                if logical != path && std::path::Path::new(logical).is_absolute() {
                    let stat = &vnode.pvi_cdir.vip_vi.vi_stat;
                    if fs::metadata(logical).is_ok_and(|file| {
                        file.dev() as u32 == stat.vst_dev as u32 && file.ino() == stat.vst_ino
                    }) {
                        return Some(logical.to_owned());
                    }
                }
            }
        }
        Some(path.into_owned())
    }
}

fn start_time(pid: u32) -> Option<(u64, u64)> {
    // SAFETY: this Darwin flavor returns exactly proc_bsdinfo.
    let info: libc::proc_bsdinfo = unsafe { proc_info(pid, libc::PROC_PIDTBSDINFO)? };
    (info.pbi_pid == pid && info.pbi_ppid == std::process::id())
        .then_some((info.pbi_start_tvsec, info.pbi_start_tvusec))
}

// SAFETY: T must be the integer-only Darwin record defined for flavor.
unsafe fn proc_info<T>(pid: u32, flavor: i32) -> Option<T> {
    let mut record = MaybeUninit::<T>::zeroed();
    let size = size_of::<T>() as i32;
    let count =
        unsafe { libc::proc_pidinfo(pid as i32, flavor, 0, record.as_mut_ptr().cast(), size) };
    (count == size).then(|| unsafe { record.assume_init() })
}

pub(super) fn lookup(tty: String, pid: u32, hint: Option<TempDir>) -> Option<super::Process> {
    if tty.is_empty() {
        return None;
    }
    Some(super::Process {
        tty: Some(PathBuf::from(tty)),
        child: ChildCwd::new(pid, hint)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty_cwd::Processes;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::fs::symlink,
        path::Path,
        process::{Child, Command, Stdio},
    };

    struct Shell(Child);

    impl Shell {
        fn new(dir: &Path) -> Self {
            Self(
                Command::new("/bin/sh")
                    .current_dir(dir)
                    .args([
                        "-c",
                        "while IFS= read -r d; do cd -- \"$d\" && printf 'ready\\n'; done",
                    ])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap(),
            )
        }

        fn change(&mut self, dir: &Path) {
            writeln!(self.0.stdin.as_mut().unwrap(), "{}", dir.display()).unwrap();
            let mut done = String::new();
            BufReader::new(self.0.stdout.as_mut().unwrap())
                .read_line(&mut done)
                .unwrap();
            assert_eq!(done, "ready\n");
        }
    }

    impl Drop for Shell {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[tokio::test]
    async fn cwd_route_selects_the_requested_registered_shell() {
        use axum::{body::Body, http::Request};
        use http_body_util::BodyExt;
        use tower::ServiceExt;

        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("one");
        let second = root.path().join("two");
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        let one = Shell::new(&first);
        let two = Shell::new(&second);
        let state = crate::AppState::new("sh", root.path().to_owned());
        let _one = state
            .pty_processes
            .register(one.0.id(), "first".into(), None)
            .unwrap();
        let _two = state
            .pty_processes
            .register(two.0.id(), "second".into(), None)
            .unwrap();
        let app = crate::build_router(state);
        for (tty, cwd) in [("first", first), ("second", second)] {
            let response = app
                .clone()
                .oneshot(
                    Request::get(format!("/api/cwd?client_tty={tty}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["cwd"], cwd.canonicalize().unwrap().to_str().unwrap());
        }
    }

    #[test]
    fn live_shell_validates_its_own_alias_and_rejects_stale_process_identity() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        let one = root.join("one");
        let two = root.join("two");
        let alias = root.join(" alias with newline\n");
        fs::create_dir(&one).unwrap();
        fs::create_dir(&two).unwrap();
        symlink(&one, &alias).unwrap();
        let mut first = Shell::new(&one);
        let hint = tempfile::tempdir().unwrap();
        fs::write(hint.path().join("cwd"), format!("{}\n", alias.display())).unwrap();
        let hint_path = hint.path().to_owned();
        let processes = Processes::default();
        let a = processes
            .register(first.0.id(), "fixture-tty".into(), Some(hint))
            .unwrap();
        let read = || processes.cwd(Some("fixture-tty"), true);
        assert_eq!(read().as_deref(), alias.to_str());
        // A command can change directory before returning to the prompt.
        first.change(&two);
        assert_eq!(read().as_deref(), two.to_str());
        assert_eq!(processes.cwd(Some("other"), true), None);
        let mut stale = ChildCwd::new(first.0.id(), None).unwrap();
        stale.start.1 = stale.start.1.wrapping_add(1);
        assert_eq!(stale.cwd(), None);
        assert!(ChildCwd::new(std::process::id(), None).is_none());
        drop(first);
        assert_eq!(read(), None);

        // An old connection's cleanup must not remove the new owner's hint.
        let second = Shell::new(&one);
        let b = processes
            .register(second.0.id(), "fixture-tty".into(), None)
            .unwrap();
        drop(a);
        assert!(!hint_path.exists());
        assert_eq!(read().as_deref(), one.to_str());
        drop(b);
        assert_eq!(read(), None);
    }
}
