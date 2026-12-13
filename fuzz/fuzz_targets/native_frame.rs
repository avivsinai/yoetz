#![no_main]
use libfuzzer_sys::fuzz_target;
use std::io::{self, Read};

#[path = "../../crates/yoetz-cli/src/browser_extension_native/frame.rs"]
mod frame;
use frame::{read_json_frame, write_json_frame, ProtocolEnvelope};

struct Fragmented<'a> {
    bytes: &'a [u8],
    width: usize,
}

impl Read for Fragmented<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let n = self.width.min(out.len());
        self.bytes.read(&mut out[..n])
    }
}

// Use the hello fixture from tests/native_extension_host.rs as a boundary
// marker after a variable-length message. read_recipe_frame uses this decoder.
fuzz_target!(|data: &[u8]| {
    let data = &data[..data.len().min(256)];
    let hello: ProtocolEnvelope =
        serde_json::from_str(include_str!("../corpus/native_frame/hello.json")).unwrap();
    let mut first = hello.clone();
    first.payload["capabilities"][0] = String::from_utf8_lossy(data).into_owned().into();
    let mut wire = Vec::new();
    write_json_frame(&mut wire, &first).unwrap();
    let first_len = wire.len();
    assert_eq!(
        u32::from_ne_bytes(wire[..4].try_into().unwrap()) as usize,
        first_len - 4
    );
    write_json_frame(&mut wire, &hello).unwrap();
    let mut reader = Fragmented {
        bytes: &wire,
        width: 1 + usize::from(data.first().copied().unwrap_or_default()) % 64,
    };
    assert_eq!(read_json_frame(&mut reader).unwrap(), first);
    assert_eq!(reader.bytes.len(), wire.len() - first_len);
    assert_eq!(read_json_frame(&mut reader).unwrap(), hello);
    assert!(reader.bytes.is_empty());
});
