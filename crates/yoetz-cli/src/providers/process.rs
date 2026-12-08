use anyhow::{anyhow, Context, Result};
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::Path;
use std::process::{Output, Stdio};
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::time::timeout;

const MAX_ERROR_CHARS: usize = 2_000;

#[derive(Debug, Error)]
#[error("{provider} CLI timed out after {seconds} seconds")]
pub(crate) struct ProcessTimeout {
    pub provider: &'static str,
    pub seconds: u64,
}

pub(crate) async fn run_output(
    binary: &OsStr,
    args: &[OsString],
    input: Option<&[u8]>,
    timeout_duration: Duration,
    workspace: &Path,
    provider: &'static str,
) -> Result<Option<Output>> {
    let mut command = Command::new(binary);
    command
        .args(args)
        .kill_on_drop(true)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .current_dir(workspace)
        .env("PWD", workspace);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context(format!("run {provider} CLI")),
        Ok(child) => child,
    };
    // Capture the process-group ID before wait can reap the leader.
    let process_group_id = child.id();
    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("capture {provider} CLI stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| anyhow!("capture {provider} CLI stderr"))?;
    let collected = timeout(timeout_duration, async {
        tokio::try_join!(
            child.wait(),
            write_input(stdin, input),
            read_all(stdout),
            read_all(stderr)
        )
    })
    .await;
    match collected {
        Err(_) => {
            terminate_process(&mut child, process_group_id)
                .await
                .context(format!("stop timed-out {provider} CLI process"))?;
            Err(ProcessTimeout {
                provider,
                seconds: timeout_duration.as_secs(),
            }
            .into())
        }
        Ok(Err(error)) => {
            let _ = terminate_process(&mut child, process_group_id).await;
            Err(error).context(format!("collect {provider} CLI output"))
        }
        Ok(Ok((status, (), stdout, stderr))) => Ok(Some(Output {
            status,
            stdout,
            stderr,
        })),
    }
}

async fn write_input(stdin: Option<ChildStdin>, input: Option<&[u8]>) -> io::Result<()> {
    // An early child exit can close stdin before a large bundle is written.
    // Its exit status and stderr carry the useful error, not BrokenPipe.
    if let (Some(mut stdin), Some(input)) = (stdin, input) {
        let result = async {
            stdin.write_all(input).await?;
            stdin.shutdown().await
        }
        .await;
        if let Err(error) = result {
            if error.kind() == io::ErrorKind::BrokenPipe {
                return Ok(());
            }
            return Err(error);
        }
    }
    Ok(())
}

pub(crate) async fn terminate_process(
    child: &mut Child,
    process_group_id: Option<u32>,
) -> io::Result<()> {
    #[cfg(not(unix))]
    let _ = process_group_id;

    #[cfg(unix)]
    if let Some(pid) = process_group_id {
        #[allow(unsafe_code)]
        let result = unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) };
        if result != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        }
    }
    match child.start_kill() {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::InvalidInput => {}
        Err(error) => return Err(error),
    }
    child.wait().await.map(|_| ())
}

pub(crate) fn remaining_timeout(
    total: Duration,
    elapsed: Duration,
    provider: &'static str,
) -> Result<Duration> {
    total
        .checked_sub(elapsed)
        .filter(|value| !value.is_zero())
        .ok_or_else(|| {
            ProcessTimeout {
                provider,
                seconds: total.as_secs(),
            }
            .into()
        })
}

async fn read_all(mut reader: impl AsyncRead + Unpin) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).await?;
    Ok(bytes)
}

pub(crate) fn bounded_diagnostic(output: &Output) -> String {
    let bytes = if output.stderr.is_empty() {
        &output.stdout
    } else {
        &output.stderr
    };
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    let char_count = trimmed.chars().count();
    let skipped = char_count.saturating_sub(MAX_ERROR_CHARS);
    let mut diagnostic: String = trimmed.chars().skip(skipped).collect();
    if skipped > 0 {
        diagnostic.insert(0, '…');
    }
    if diagnostic.is_empty() {
        format!("process exited with {}", output.status)
    } else {
        diagnostic
    }
}
