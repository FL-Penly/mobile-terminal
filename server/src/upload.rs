//! Receive large bodies with backpressure. Only completed files acquire their
//! public names; an interrupted request drops its temporary path.
use axum::{
    body::{to_bytes, Body, HttpBody},
    http::StatusCode,
};
use chrono::Local;
use futures_util::StreamExt;
use std::{
    fs,
    io::{self, Write},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tempfile::{NamedTempFile, TempPath};
use tokio::io::{AsyncWriteExt, BufWriter};

use super::ApiError;

const MAX_BYTES: usize = 50 * 1024 * 1024;
const BUFFER_BYTES: usize = 64 * 1024;

pub(super) enum Upload {
    Draft,
    Attachment { stem: String, extension: String },
}

fn read_error() -> ApiError {
    (
        StatusCode::BAD_REQUEST,
        "read_error".into(),
        "Failed to read body".into(),
    )
}

impl Upload {
    fn error(&self, code: &str, error: impl std::fmt::Display) -> ApiError {
        let code = match self {
            Self::Draft => code,
            Self::Attachment { .. } => "write_error",
        };
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            code.into(),
            error.to_string(),
        )
    }

    fn empty(&self) -> ApiError {
        let message = match self {
            Self::Draft => "No text provided",
            Self::Attachment { .. } => "No file data",
        };
        (StatusCode::BAD_REQUEST, "empty_body".into(), message.into())
    }

    fn temporary(&self, dir: &Path) -> Result<NamedTempFile, ApiError> {
        fs::create_dir_all(dir).map_err(|e| self.error("directory_create_failed", e))?;
        tempfile::Builder::new()
            .prefix(".upload-")
            .permissions(fs::Permissions::from_mode(0o666))
            .tempfile_in(dir)
            .map_err(|e| self.error("file_create_failed", e))
    }

    fn publish(&self, mut temp: TempPath, dir: &Path) -> Result<PathBuf, ApiError> {
        let (stem, extension) = match self {
            Self::Draft => (Local::now().format("%Y%m%d-%H%M%S-%3f").to_string(), "md"),
            Self::Attachment { stem, extension } => {
                let ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                (format!("{stem}_{ms}"), extension.as_str())
            }
        };
        let mut collision = 0u64;
        loop {
            let name = if collision == 0 {
                format!("{stem}.{extension}")
            } else {
                format!("{stem}-{collision}.{extension}")
            };
            let path = dir.join(name);
            match temp.persist_noclobber(&path) {
                Ok(()) => return Ok(path),
                Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
                    temp = e.path;
                    collision += 1;
                }
                Err(e) => return Err(self.error("file_create_failed", e.error)),
            }
        }
    }

    pub(super) async fn store(self, body: Body, dir: PathBuf) -> Result<PathBuf, ApiError> {
        let task_error = |e: tokio::task::JoinError| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                "write_task_failed".into(),
                e.to_string(),
            )
        };
        if body.size_hint().lower() > MAX_BYTES as u64 {
            return Err(read_error());
        }
        if body
            .size_hint()
            .upper()
            .is_some_and(|size| size <= BUFFER_BYTES as u64)
        {
            // Small bodies need a single trip to the blocking pool.
            let data = to_bytes(body, BUFFER_BYTES)
                .await
                .map_err(|_| read_error())?;
            if data.is_empty() {
                return Err(self.empty());
            }
            return tokio::task::spawn_blocking(move || {
                let mut file = self.temporary(&dir)?;
                file.write_all(&data)
                    .map_err(|e| self.error("write_failed", e))?;
                self.publish(file.into_temp_path(), &dir)
            })
            .await
            .map_err(task_error)?;
        }
        let mut stream = body.into_data_stream();
        let mut data = loop {
            match stream.next().await {
                Some(Ok(data)) if data.is_empty() => continue,
                Some(Ok(data)) => break data,
                Some(Err(_)) => return Err(read_error()),
                None => return Err(self.empty()),
            }
        };
        let (upload, dir, file) =
            tokio::task::spawn_blocking(move || self.temporary(&dir).map(|file| (self, dir, file)))
                .await
                .map_err(task_error)??;
        let (file, temp) = file.into_parts();
        let mut writer = BufWriter::with_capacity(BUFFER_BYTES, tokio::fs::File::from_std(file));
        let mut remaining = MAX_BYTES;
        loop {
            remaining = remaining.checked_sub(data.len()).ok_or_else(read_error)?;
            writer
                .write_all(&data)
                .await
                .map_err(|e| upload.error("write_failed", e))?;
            match stream.next().await {
                Some(Ok(next)) => data = next,
                Some(Err(_)) => return Err(read_error()),
                None => break,
            }
        }
        writer
            .flush()
            .await
            .map_err(|e| upload.error("write_failed", e))?;
        drop(writer);
        tokio::task::spawn_blocking(move || upload.publish(temp, &dir))
            .await
            .map_err(task_error)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::stream;

    fn attachment() -> Upload {
        Upload::Attachment {
            stem: "same".into(),
            extension: "txt".into(),
        }
    }

    #[tokio::test]
    async fn concurrent_uploads_return_distinct_complete_files() {
        let dir = tempfile::tempdir().unwrap();
        let jobs = (0..32u8).map(|id| {
            let dir = dir.path().to_owned();
            async move {
                let path = attachment()
                    .store(Body::from(vec![id; 16]), dir)
                    .await
                    .unwrap();
                (id, path)
            }
        });
        let results = futures_util::future::join_all(jobs).await;
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 32);
        for (id, path) in results {
            assert_eq!(fs::read(path).unwrap(), vec![id; 16]);
        }
    }

    #[tokio::test]
    async fn cancelled_and_over_limit_streams_leave_no_files() {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(1);
        let body = Body::from_stream(stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|b| (Ok::<_, io::Error>(b), rx))
        }));
        let task = tokio::spawn(Upload::Draft.store(body, dir.path().to_owned()));
        tx.send(Bytes::from(vec![1; BUFFER_BYTES + 1]))
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if fs::read_dir(dir.path()).unwrap().count() > 0 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            }
        })
        .await
        .unwrap();
        assert!(fs::read_dir(dir.path()).unwrap().all(|f| f
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".upload-")));
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);

        let data = Bytes::from(vec![0; 1024 * 1024]);
        let body = Body::from_stream(stream::iter(
            (0..51).map(move |_| Ok::<_, io::Error>(data.clone())),
        ));
        let (status, code, _) = attachment()
            .store(body, dir.path().to_owned())
            .await
            .unwrap_err();
        assert_eq!(
            (status, code.as_str()),
            (StatusCode::BAD_REQUEST, "read_error")
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}
