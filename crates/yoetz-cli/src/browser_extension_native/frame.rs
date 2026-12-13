use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Read, Write};
use thiserror::Error;

pub const MAX_CHROME_NATIVE_EXTENSION_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_FRAME_BYTES: usize = MAX_CHROME_NATIVE_EXTENSION_MESSAGE_BYTES;

#[derive(Debug, Error)]
#[error("frame is too large: {len} bytes, max {max} bytes")]
pub(super) struct FrameTooLargeError {
    len: usize,
    max: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ProtocolEnvelope {
    pub protocol_version: u32,
    pub transport: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability_token: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub payload: Value,
}

pub fn write_json_frame<W: Write>(writer: &mut W, value: &ProtocolEnvelope) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    write_frame(writer, &bytes)
}

pub fn read_json_frame<R: Read>(reader: &mut R) -> Result<ProtocolEnvelope> {
    let bytes = read_frame(reader)?;
    let envelope = serde_json::from_slice(&bytes)?;
    Ok(envelope)
}

pub fn write_frame<W: Write>(writer: &mut W, bytes: &[u8]) -> Result<()> {
    write_frame_with_limit(writer, bytes, MAX_FRAME_BYTES)
}

pub(super) fn write_frame_with_limit<W: Write>(
    writer: &mut W,
    bytes: &[u8],
    max: usize,
) -> Result<()> {
    if bytes.len() > max {
        return Err(FrameTooLargeError {
            len: bytes.len(),
            max,
        }
        .into());
    }
    let len = u32::try_from(bytes.len()).context("frame length exceeds u32")?;
    writer.write_all(&len.to_ne_bytes())?;
    writer.write_all(bytes)?;
    writer.flush()?;
    Ok(())
}

pub fn read_frame<R: Read>(reader: &mut R) -> Result<Vec<u8>> {
    let mut len_buf = [0_u8; 4];
    reader.read_exact(&mut len_buf)?;
    let len = u32::from_ne_bytes(len_buf) as usize;
    if len > MAX_FRAME_BYTES {
        let mut frame_body = reader.take(len as u64);
        io::copy(&mut frame_body, &mut io::sink())?;
        return Err(FrameTooLargeError {
            len,
            max: MAX_FRAME_BYTES,
        }
        .into());
    }
    let mut bytes = vec![0_u8; len];
    reader.read_exact(&mut bytes)?;
    Ok(bytes)
}
