#![no_main]
//! Raw fuzz target for the native-messaging length-prefixed frame reader
//! (`crates/yoetz-cli/src/browser_extension_native/frame.rs::read_json_frame`),
//! reading the fuzz bytes directly as the wire stream. Unlike `native_frame.rs`,
//! which always writes two well-formed frames first, this target feeds raw
//! bytes: truncations, oversized length prefixes, and non-UTF-8 bodies are the
//! input, not generated around.
//!
//! Respects the existing bounded reader design:
//! - a frame length above `MAX_FRAME_BYTES` (64 MiB) must return an error.
//!   The 4 KiB CI bound cannot supply a whole oversized body, so the separate
//!   whole-body drain branch is unreachable in this workflow and is not
//!   evidence for bounded draining;
//! - a frame at or under the limit must read exactly the declared bytes —
//!   a truncated stream is a clean `Err`, never a panic or hang;
//! - after a successful read the reader is positioned exactly after the frame,
//!   and when the JSON body deserializes, the returned envelope equals parsing
//!   the same bytes directly (no transformation inside the reader), and the
//!   writer reproduces a re-readable frame for it.
//!
//! All streams are finite in-memory slices; `read_json_frame` must never
//! block. Any panic, hang, or invariant violation is a defect in the frame
//! reader, not something to fix in this target.

use libfuzzer_sys::fuzz_target;
use std::io::{self, Cursor, Read};

#[path = "../../crates/yoetz-cli/src/browser_extension_native/frame.rs"]
mod frame;
use frame::{read_frame, read_json_frame, write_json_frame, ProtocolEnvelope, MAX_FRAME_BYTES};

/// Wraps a cursor and records how many bytes were consumed, so the target can
/// assert the exact-position and bounded-drain contracts.
struct CountingReader<'a> {
    inner: Cursor<&'a [u8]>,
    consumed: usize,
}

impl<'a> CountingReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            inner: Cursor::new(bytes),
            consumed: 0,
        }
    }
}

impl Read for CountingReader<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(out)?;
        self.consumed += n;
        Ok(n)
    }
}

fuzz_target!(|data: &[u8]| {
    if data.len() < 4 {
        // Shorter than a length prefix: clean error, never a panic.
        let mut reader = CountingReader::new(data);
        assert!(read_json_frame(&mut reader).is_err());
        return;
    }

    let declared_len = u64::from(u32::from_ne_bytes(data[..4].try_into().unwrap()));
    let available = (data.len() - 4) as u64;

    if declared_len > MAX_FRAME_BYTES as u64 {
        // At the 4 KiB CI bound only the truncated oversized-frame path is
        // reachable. The whole-body drain branch below requires a manual run
        // with a much larger input and is not claimed as CI evidence.
        let mut reader = CountingReader::new(data);
        let result = read_frame(&mut reader);
        if available >= declared_len {
            let err = result.unwrap_err();
            assert!(
                err.to_string().contains("frame is too large"),
                "unexpected error for oversized frame: {err}"
            );
            assert_eq!(
                reader.consumed as u64,
                4 + declared_len,
                "oversized frame must be drained, not allocated"
            );
        } else {
            assert!(result.is_err());
        }
        return;
    }

    let declared = declared_len as usize;
    if declared > available as usize {
        // Truncated in-bounds frame: clean error, no partial envelope.
        let mut reader = CountingReader::new(data);
        assert!(read_json_frame(&mut reader).is_err());
        return;
    }

    // In-bounds frame with its whole body present: exactly the declared bytes
    // are consumed, the reader stops right after the frame, and the body is
    // returned verbatim.
    let frame_body = &data[4..4 + declared];
    let mut reader = CountingReader::new(data);
    let bytes = read_frame(&mut reader).unwrap();
    assert_eq!(reader.consumed, 4 + declared);
    assert_eq!(&bytes[..], frame_body);

    // Determinism: replaying the same stream yields the same bytes.
    let mut replay = CountingReader::new(data);
    assert_eq!(read_frame(&mut replay).unwrap(), bytes);

    // When the JSON body deserializes, the reader returns exactly what a
    // direct parse of the frame bytes returns; when it does not, the reader
    // fails cleanly. Either way there is no transformation inside the reader.
    match serde_json::from_slice::<ProtocolEnvelope>(&bytes) {
        Ok(direct) => {
            let mut fresh = CountingReader::new(data);
            let via_reader = read_json_frame(&mut fresh).unwrap();
            assert_eq!(via_reader, direct);

            // Round-trip the attacker-shaped envelope through the writer: the
            // length prefix must match, and the reader must re-read the same
            // envelope byte-identically from the finite in-memory stream.
            let mut wire = Vec::new();
            write_json_frame(&mut wire, &direct).unwrap();
            assert_eq!(
                u32::from_ne_bytes(wire[..4].try_into().unwrap()) as usize,
                wire.len() - 4
            );
            let mut re = Cursor::new(wire.as_slice());
            assert_eq!(read_json_frame(&mut re).unwrap(), direct);
            assert_eq!(re.position() as usize, wire.len());
        }
        Err(_) => {
            let mut fresh = CountingReader::new(data);
            assert!(read_json_frame(&mut fresh).is_err());
        }
    }
});
