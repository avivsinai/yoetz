use crate::types::{Bundle, BundleFile, BundleStats};
use anyhow::{anyhow, Context, Result};
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

const ALL_GENERATED_LOCK_FILES: &[&str] = &[
    "Cargo.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "go.sum",
    "uv.lock",
    "poetry.lock",
    "Gemfile.lock",
    "composer.lock",
    "flake.lock",
    "bun.lock",
    "npm-shrinkwrap.json",
    "Pipfile.lock",
    "Podfile.lock",
    "pubspec.lock",
    "mix.lock",
];

/// Options for building a file bundle for LLM context.
#[derive(Debug, Clone)]
pub struct BundleOptions {
    pub root: PathBuf,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub max_file_bytes: usize,
    pub max_total_bytes: usize,
    pub include_all: bool,
    pub include_hidden: bool,
    pub include_binary: bool,
}

impl Default for BundleOptions {
    fn default() -> Self {
        Self {
            root: PathBuf::from("."),
            include: Vec::new(),
            exclude: Vec::new(),
            max_file_bytes: 200_000,
            max_total_bytes: 5_000_000,
            include_all: false,
            include_hidden: false,
            include_binary: false,
        }
    }
}

/// Expand `~` or `~/…` to the user's home directory.
fn expand_tilde(path: &str) -> String {
    if path == "~" {
        std::env::var("HOME").unwrap_or_else(|_| path.to_string())
    } else if let Some(rest) = path.strip_prefix("~/") {
        match std::env::var("HOME") {
            Ok(home) => format!("{home}/{rest}"),
            Err(_) => path.to_string(),
        }
    } else {
        path.to_string()
    }
}

/// Returns `true` if the string contains glob metacharacters.
fn has_glob_chars(s: &str) -> bool {
    s.contains('*') || s.contains('?') || s.contains('[') || s.contains('{')
}

fn bundle_walker(root: &Path, options: &BundleOptions) -> WalkBuilder {
    let mut walker = WalkBuilder::new(root);
    walker
        .hidden(!options.include_hidden)
        .sort_by_file_path(|a, b| a.cmp(b))
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .ignore(true)
        // A `.git` folder, and the `.git` file of a worktree or submodule.
        .filter_entry(|entry| entry.file_name() != ".git");
    walker
}

/// True when the path, as spelled or as its symlinks resolve, lies inside a
/// `.git` folder.
fn is_inside_git(path: &Path) -> bool {
    let in_git = |path: &Path| path.components().any(|part| part.as_os_str() == ".git");
    in_git(path) || path.canonicalize().is_ok_and(|real| in_git(&real))
}

fn is_generated_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            ALL_GENERATED_LOCK_FILES.contains(&name)
                || [".min.js", ".min.css", ".js.map", ".css.map"]
                    .iter()
                    .any(|suffix| name.ends_with(suffix))
        })
}

/// Process a single file into a [`BundleFile`] entry.
///
/// Returns `(BundleFile, content_bytes_consumed, content_chars)`.
fn process_file(
    path: &Path,
    display_path: String,
    max_file_bytes: usize,
    max_total_bytes: usize,
    current_total: usize,
    include_binary: bool,
) -> Result<(BundleFile, usize, usize)> {
    let FileRead {
        prefix,
        suffix,
        sha256,
        total: file_size,
    } = read_and_hash(path, max_file_bytes).with_context(|| format!("read file {display_path}"))?;
    let truncated_by_size = file_size > max_file_bytes;
    let (mut content, mut truncated, mut is_binary) =
        extract_text(&prefix, max_file_bytes, truncated_by_size);
    let mut tail = None;
    if truncated_by_size && !is_binary {
        match truncated_parts(content.as_deref().unwrap_or(""), &suffix, max_file_bytes) {
            Some((head, kept_tail)) => {
                content = Some(head);
                tail = kept_tail;
            }
            None => {
                content = None;
                is_binary = true;
            }
        }
    }

    if is_binary && !include_binary {
        return Ok((
            BundleFile {
                path: display_path,
                bytes: file_size,
                sha256,
                truncated,
                is_binary,
                content: None,
                tail: None,
            },
            0,
            0,
        ));
    }

    let mut content_len = content
        .as_ref()
        .map(|c| c.len())
        .unwrap_or(0)
        .saturating_add(tail.as_ref().map(|c| c.len()).unwrap_or(0));
    if content_len > 0 && current_total.saturating_add(content_len) > max_total_bytes {
        content = None;
        tail = None;
        truncated = true;
        content_len = 0;
    }

    let content_chars = content.as_ref().map(|c| c.chars().count()).unwrap_or(0)
        + tail.as_ref().map(|c| c.chars().count()).unwrap_or(0);

    Ok((
        BundleFile {
            path: display_path,
            bytes: file_size,
            sha256,
            truncated,
            is_binary,
            content,
            tail,
        },
        content_len,
        content_chars,
    ))
}

/// Walk the filesystem and collect files into a [`Bundle`] for LLM context.
///
/// Respects `.gitignore`, include/exclude globs, and size limits.
/// Handles tilde (`~`) expansion and absolute file paths in include patterns.
pub fn build_bundle(prompt: &str, options: BundleOptions) -> Result<Bundle> {
    // Existing paths stay literal, even when their names contain glob characters.
    let mut direct_files: Vec<(PathBuf, String)> = Vec::new();
    let mut direct_directories: Vec<(PathBuf, String)> = Vec::new();
    let mut glob_patterns: Vec<String> = Vec::new();

    for pattern in &options.include {
        let expanded = expand_tilde(pattern);
        let resolved_path = if Path::new(&expanded).is_absolute() {
            PathBuf::from(&expanded)
        } else {
            options.root.join(&expanded)
        };
        if resolved_path.is_file() {
            direct_files.push((resolved_path, expanded));
            continue;
        }
        if resolved_path.is_dir() {
            // Drop `.` and doubled separators: excludes match on the spelling.
            let tidy = |path: &Path| -> PathBuf {
                path.components()
                    .filter(|part| !matches!(part, Component::CurDir))
                    .collect()
            };
            let directory = options.root.join(tidy(Path::new(&expanded)));
            // Test the supplied name and, for a symlink, the folder it
            // resolves to: the walk follows its own root.
            if is_inside_git(&directory) {
                return Err(anyhow!(
                    "-f folder is inside .git: {}; name single files with -f instead",
                    Path::new(&expanded).display()
                ));
            }
            let display = tidy(Path::new(&expanded)).to_string_lossy().to_string();
            direct_directories.push((
                if Path::new(&expanded).is_absolute() {
                    resolved_path.components().collect()
                } else {
                    directory
                },
                display,
            ));
            continue;
        }
        if has_glob_chars(&expanded) {
            glob_patterns.push(expanded);
            continue;
        }
        if expanded.contains(',') {
            return Err(anyhow!(
                "comma-separated file lists are not supported in `-f/--files`; repeat the flag instead (for example: `-f first -f second`)"
            ));
        }
        return Err(anyhow!(
            "-f path not found or not a file: {}",
            Path::new(&expanded).display()
        ));
    }

    let exclude_expanded: Vec<String> = options.exclude.iter().map(|p| expand_tilde(p)).collect();

    let mut collected = Collected::default();

    // 1. Read literal files in caller order.
    for (file_path, display_path) in &direct_files {
        collected.add(file_path, display_path.clone(), &options)?;
    }

    // 2. Walk each literal directory from its own root. This permits hidden
    // and external roots while keeping hidden files inside them filtered.
    let mut exclude_builder = OverrideBuilder::new(&options.root);
    for pattern in &exclude_expanded {
        exclude_builder.add(&format!("!{}", pattern))?;
    }
    let excludes = exclude_builder.build()?;
    for (named_directory, display_directory) in &direct_directories {
        // A folder inside the bundle root can have two names there: the one
        // the caller wrote and, through a symlink, its real one. Excludes
        // are rooted at the bundle root and must hold for both.
        let directory = &supplied_in_root(&options.root, named_directory);
        let resolved = &in_root_coordinates(&options.root, named_directory);
        // A walk never tests its own root against the overrides, so test the
        // named folder and its parents here.
        if is_excluded(&excludes, &options.root, directory, true)
            || is_excluded(&excludes, &options.root, resolved, true)
        {
            continue;
        }
        // Naming a folder selects every file under it, also hidden and
        // ignored ones, as `-f folder` always did. Only `.git` and the
        // caller's excludes are left out.
        let mut walker = WalkBuilder::new(directory);
        walker
            .standard_filters(false)
            .sort_by_file_path(|a, b| a.cmp(b))
            .overrides(excludes.clone())
            .filter_entry(|entry| entry.file_name() != ".git");

        for entry in walker.build() {
            let entry = entry?;
            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                continue;
            }

            let path = entry.path();
            let relative_path = path.strip_prefix(directory).unwrap_or(path);
            // The walker tested the supplied name. Test the real name too.
            if resolved != directory
                && is_excluded(
                    &excludes,
                    &options.root,
                    &resolved.join(relative_path),
                    false,
                )
            {
                continue;
            }
            let display_path = Path::new(display_directory)
                .join(relative_path)
                .to_string_lossy()
                .to_string();
            collected.add(path, display_path, &options)?;
        }
    }

    // 3. Walk the root tree for globs, or for --all.
    // With a glob the walk yields only files the glob selects, and files or
    // folders named with -f are already collected. So without a glob, every
    // file this walk still adds was reached by --all alone.
    let skip_generated = options.include_all && glob_patterns.is_empty();
    let mut skipped_generated = 0usize;
    let mut matched_globs = HashSet::new();
    if !glob_patterns.is_empty() || options.include_all {
        // A walk skips `.git` entries below its root, but not a root that is
        // itself inside one.
        if is_inside_git(&options.root) {
            return Err(anyhow!(
                "bundle root is inside .git: {}; name single files with -f instead",
                options.root.display()
            ));
        }
        let mut override_builder = OverrideBuilder::new(&options.root);
        let mut glob_matchers = Vec::with_capacity(glob_patterns.len());
        for pattern in &glob_patterns {
            override_builder.add(pattern)?;
            let mut matcher_builder = OverrideBuilder::new(&options.root);
            matcher_builder.add(pattern)?;
            glob_matchers.push(matcher_builder.build()?);
        }
        for pattern in &exclude_expanded {
            override_builder.add(&format!("!{}", pattern))?;
        }
        let overrides = override_builder.build()?;

        let mut walker = bundle_walker(&options.root, &options);
        walker.overrides(overrides);
        if !glob_patterns.is_empty() {
            // An override that matches also beats the ignore files. So the
            // globs select only from what a walk without them reaches. Hidden
            // files stay in, because a glob may match them.
            let not_ignored: HashSet<PathBuf> = bundle_walker(&options.root, &options)
                .hidden(false)
                .build()
                .flatten()
                .map(ignore::DirEntry::into_path)
                .collect();
            walker.filter_entry(move |entry| not_ignored.contains(entry.path()));
        }

        for entry in walker.build() {
            let entry = entry?;
            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                continue;
            }

            let path = entry.path();
            if skip_generated && is_generated_file(path) && !collected.holds(path) {
                skipped_generated += 1;
                continue;
            }
            for (index, matcher) in glob_matchers.iter().enumerate() {
                if matcher.matched(path, false).is_whitelist() {
                    matched_globs.insert(index);
                }
            }
            let rel_path = path
                .strip_prefix(&options.root)
                .unwrap_or(path)
                .to_string_lossy()
                .to_string();
            collected.add(path, rel_path, &options)?;
        }
    }

    let Collected {
        mut files,
        total_bytes,
        total_chars,
        ..
    } = collected;
    files.sort_by(|a, b| a.path.cmp(&b.path));

    let unmatched_patterns: Vec<String> = glob_patterns
        .iter()
        .enumerate()
        .filter(|(index, _)| !matched_globs.contains(index))
        .map(|(_, pattern)| pattern.clone())
        .collect();
    for pattern in &unmatched_patterns {
        eprintln!(
            "warning: glob pattern added no files (after ignore, hidden and exclude rules): {pattern}"
        );
    }

    let stats = BundleStats {
        file_count: files.len(),
        total_bytes,
        total_chars,
        estimated_tokens: estimate_tokens(prompt.chars().count() + total_chars),
    };

    Ok(Bundle {
        prompt: prompt.to_string(),
        files,
        stats,
        unmatched_patterns,
        skipped_generated,
    })
}

/// Files gathered so far, with the running totals the size budget needs.
#[derive(Default)]
struct Collected {
    files: Vec<BundleFile>,
    seen: HashSet<PathBuf>,
    total_bytes: usize,
    total_chars: usize,
}

impl Collected {
    /// True when this file (by canonical path) is already in.
    fn holds(&self, path: &Path) -> bool {
        file_identity(path).is_ok_and(|identity| self.seen.contains(&identity))
    }

    /// Add one file unless the same file (by canonical path) is already in.
    fn add(&mut self, path: &Path, display_path: String, options: &BundleOptions) -> Result<()> {
        let identity =
            file_identity(path).with_context(|| format!("resolve file {}", path.display()))?;
        if !self.seen.insert(identity) {
            return Ok(());
        }
        let (file, consumed_bytes, consumed_chars) = process_file(
            path,
            display_path,
            options.max_file_bytes,
            options.max_total_bytes,
            self.total_bytes,
            options.include_binary,
        )?;
        self.total_bytes = self.total_bytes.saturating_add(consumed_bytes);
        self.total_chars += consumed_chars;
        self.files.push(file);
        Ok(())
    }
}

/// True when `path`, or one of its parent folders inside `root`, matches an
/// exclude. `excludes` holds only ignore globs and is rooted at `root`.
fn is_excluded(
    excludes: &ignore::overrides::Override,
    root: &Path,
    path: &Path,
    is_dir: bool,
) -> bool {
    excludes.matched(path, is_dir).is_ignore()
        || path
            .ancestors()
            .skip(1)
            .take_while(|parent| *parent != root && parent.starts_with(root))
            .any(|parent| excludes.matched(parent, true).is_ignore())
}

/// Spell a folder relative to the bundle root by its supplied name, without
/// resolving symlinks below the root, when that name lies inside the root.
///
/// The caller can reach the root itself through another spelling (a symlink
/// to the checkout, or an absolute path while the root is `.`). So find the
/// nearest parent of the supplied path that resolves to the root, and keep
/// the supplied names below it.
fn supplied_in_root(root: &Path, directory: &Path) -> PathBuf {
    if directory.starts_with(root) {
        return directory.to_path_buf();
    }
    let Ok(root_real) = root.canonicalize() else {
        return directory.to_path_buf();
    };
    directory
        .ancestors()
        .find(|parent| parent.canonicalize().is_ok_and(|real| real == root_real))
        .and_then(|parent| directory.strip_prefix(parent).ok())
        .map(|relative| root.join(relative))
        .unwrap_or_else(|| directory.to_path_buf())
}

/// Spell a folder that lies inside the bundle root relative to that root.
///
/// Excludes are rooted at the bundle root, so an absolute spelling of an
/// in-root folder would never match them. A folder outside the root is
/// returned unchanged.
fn in_root_coordinates(root: &Path, directory: &Path) -> PathBuf {
    let (Ok(root_real), Ok(directory_real)) = (root.canonicalize(), directory.canonicalize())
    else {
        return directory.to_path_buf();
    };
    match directory_real.strip_prefix(&root_real) {
        Ok(relative) => root.join(relative),
        Err(_) => directory.to_path_buf(),
    }
}

fn file_identity(path: &Path) -> Result<PathBuf> {
    path.canonicalize()
        .with_context(|| format!("canonicalize {}", path.display()))
}

/// Bytes of `--max-file-bytes` that the head of a truncated file may use.
/// The tail may use the rest.
fn head_budget(max_bytes: usize) -> usize {
    if max_bytes == 0 {
        0
    } else {
        (max_bytes.saturating_mul(3) / 4).max(1)
    }
}

/// Head and tail of a file that is larger than `max_bytes`.
///
/// `window` is the valid text of the first `max_bytes` bytes. `suffix` holds
/// the last bytes of the file as `read_and_hash` keeps them: the tail window
/// plus, when the file has them, the 3 bytes before the window.
///
/// Returns `None` when the tail window is not text (the file is binary).
/// Each part ends, or starts, on a line end when that costs at most half of
/// the part. Otherwise the cut is on a character boundary, so one very long
/// line still fills its part.
fn truncated_parts(
    window: &str,
    suffix: &[u8],
    max_bytes: usize,
) -> Option<(String, Option<String>)> {
    let mut head_end = head_budget(max_bytes).min(window.len());
    while !window.is_char_boundary(head_end) {
        head_end -= 1;
    }
    if let Some(newline) = window[..head_end].rfind('\n') {
        if newline + 1 >= head_end.div_ceil(2) {
            head_end = newline + 1;
        }
    }
    let head = window[..head_end].to_string();

    let tail_budget = max_bytes - head_budget(max_bytes);
    let tail_window = &suffix[suffix.len().saturating_sub(tail_budget)..];
    if tail_window.contains(&0) {
        return None;
    }
    let window_start = suffix.len() - tail_window.len();
    let after_line_end = window_start > 0 && suffix[window_start - 1] == b'\n';
    // The window can start inside a character: at most 3 continuation bytes.
    let is_continuation = |byte: &u8| *byte & 0xC0 == 0x80;
    let start = tail_window
        .iter()
        .take(3)
        .take_while(|byte| is_continuation(byte))
        .count();
    if start > 0 {
        // Drop those bytes only when they end one valid character that
        // starts before the window. Other continuation bytes are not text.
        let lead = suffix[..window_start]
            .iter()
            .rposition(|byte| !is_continuation(byte))
            .filter(|lead| window_start - lead <= 3)?;
        let split = std::str::from_utf8(&suffix[lead..window_start + start]).ok()?;
        if split.chars().count() != 1 {
            return None;
        }
    }
    let mut tail = std::str::from_utf8(&tail_window[start..]).ok()?;
    if !after_line_end {
        if let Some(newline) = tail.find('\n') {
            if newline < tail.len() / 2 {
                tail = &tail[newline + 1..];
            }
        }
    }
    Some((head, (!tail.is_empty()).then(|| tail.to_string())))
}

fn extract_text(
    data: &[u8],
    max_bytes: usize,
    truncated_by_size: bool,
) -> (Option<String>, bool, bool) {
    let slice = if truncated_by_size {
        &data[..max_bytes.min(data.len())]
    } else {
        data
    };

    if slice.contains(&0) {
        return (None, truncated_by_size, true);
    }

    match std::str::from_utf8(slice) {
        Ok(s) => (Some(s.to_string()), truncated_by_size, false),
        // The size cut can split the last character: `error_len()` is `None`
        // only for such an incomplete tail. Any other error is invalid UTF-8,
        // so the file is binary however much valid text precedes it.
        Err(e) if truncated_by_size && e.error_len().is_none() => {
            let valid = e.valid_up_to();
            let s = std::str::from_utf8(&slice[..valid]).unwrap_or("");
            (Some(s.to_string()), true, false)
        }
        Err(_) => (None, truncated_by_size, true),
    }
}

struct FileRead {
    /// The first `max_bytes` bytes of the file.
    prefix: Vec<u8>,
    /// The last bytes of the file: the tail budget plus 3 bytes, which can
    /// hold the start of a character that the tail cut splits.
    suffix: Vec<u8>,
    sha256: String,
    total: usize,
}

/// Read a file once: hash all of it, keep its first `max_bytes` bytes and a
/// bounded window of its last bytes.
fn read_and_hash(path: &std::path::Path, max_bytes: usize) -> anyhow::Result<FileRead> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    let mut prefix = Vec::with_capacity(std::cmp::min(max_bytes, buf.len()));
    let suffix_len = (max_bytes - head_budget(max_bytes)).saturating_add(3);
    let mut suffix: Vec<u8> = Vec::new();
    let mut total = 0usize;
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        total += read;
        hasher.update(&buf[..read]);
        if prefix.len() < max_bytes {
            let remaining = max_bytes - prefix.len();
            let take = remaining.min(read);
            prefix.extend_from_slice(&buf[..take]);
        }
        suffix.extend_from_slice(&buf[..read]);
        // Trim at twice the window: the copy cost stays linear in the file
        // size, also with a large `max_bytes`.
        if suffix.len() > suffix_len.saturating_mul(2) {
            suffix.drain(..suffix.len() - suffix_len);
        }
    }
    if suffix.len() > suffix_len {
        suffix.drain(..suffix.len() - suffix_len);
    }
    Ok(FileRead {
        prefix,
        suffix,
        sha256: hex::encode(hasher.finalize()),
        total,
    })
}

/// Rough token count estimate (~4 chars per token).
pub fn estimate_tokens(chars: usize) -> usize {
    // Rough heuristic: 4 chars per token.
    chars.div_ceil(4)
}

#[cfg(test)]
mod tests {
    use super::extract_text;
    use super::{build_bundle, estimate_tokens, expand_tilde, has_glob_chars, BundleOptions};
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn extract_text_truncates_utf8_safely() {
        let text = "hello 🙂 world";
        let bytes = text.as_bytes();
        let cut = bytes.iter().position(|b| *b == 0xF0).unwrap_or(bytes.len());
        let data = &bytes[..cut + 1];
        let (content, truncated, is_binary) = extract_text(data, data.len(), true);
        assert!(truncated);
        assert!(!is_binary);
        let content = content.expect("expected utf-8 content");
        assert!(content.starts_with("hello "));
    }

    #[test]
    fn large_binary_file_with_a_text_header_is_binary() {
        let root = tempfile::tempdir().unwrap();
        let mut data = b"%PDF-1.7\n".to_vec();
        data.extend(std::iter::repeat_n([0xff, 0xfe, 0xe2], 100).flatten());
        fs::write(root.path().join("scan.pdf"), &data).unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["scan.pdf".to_string()],
                max_file_bytes: 64, // smaller than the file: the size cut applies
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert!(bundle.files[0].is_binary);
        assert_eq!(bundle.files[0].content, None);
    }

    #[test]
    fn bundle_truncation_keeps_complete_head_and_tail_lines() {
        let root = tempfile::tempdir().unwrap();
        let text: String = (0..100).map(|index| format!("line {index:04}\n")).collect();
        fs::write(root.path().join("long.txt"), &text).unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["long.txt".to_string()],
                max_file_bytes: 101,
                ..BundleOptions::default()
            },
        )
        .unwrap();

        let file = &bundle.files[0];
        let json = serde_json::to_value(file).unwrap();
        let expected_head: String = (0..7).map(|index| format!("line {index:04}\n")).collect();
        let expected_tail: String = (98..100)
            .map(|index| format!("line {index:04}\n"))
            .collect();
        assert_eq!(file.content.as_deref(), Some(expected_head.as_str()));
        assert_eq!(json["tail"].as_str(), Some(expected_tail.as_str()));
        assert_eq!(file.bytes, text.len());
        assert!(file.truncated);
        assert!(bundle.stats.total_bytes <= 101);
        assert_eq!(bundle.stats.total_bytes, 90);
    }

    #[test]
    fn bundle_truncation_long_line_keeps_utf8_boundaries() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("long.txt"), "🙂ab".repeat(100)).unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["long.txt".to_string()],
                max_file_bytes: 10,
                ..BundleOptions::default()
            },
        )
        .unwrap();

        let file = &bundle.files[0];
        let json = serde_json::to_value(file).unwrap();
        let head = file.content.as_deref().unwrap();
        let tail = json["tail"].as_str().unwrap();
        assert!(!head.is_empty());
        assert_eq!(head, "🙂ab");
        assert_eq!(tail, "ab");
        assert!(head.len() + tail.len() <= 10);
        assert!(!file.is_binary);
    }

    fn truncated_file(data: &[u8], max_file_bytes: usize) -> crate::types::BundleFile {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("big"), data).unwrap();
        let mut bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["big".to_string()],
                max_file_bytes,
                ..BundleOptions::default()
            },
        )
        .unwrap();
        bundle.files.remove(0)
    }

    #[test]
    fn truncation_fills_both_parts_of_a_file_with_one_long_line() {
        // A short first line, then one long line that ends the file.
        let mut data = b"<?xml version=\"1.0\"?>\n".to_vec();
        data.extend(std::iter::repeat_n(b'x', 4000));
        data.push(b'\n');

        let file = truncated_file(&data, 400);

        assert!(!file.is_binary);
        assert_eq!(file.content.as_deref().map(str::len), Some(300));
        let tail = file.tail.expect("the long last line fills the tail");
        assert_eq!(tail.len(), 100);
        assert!(tail.ends_with("x\n"));
    }

    #[test]
    fn truncation_keeps_a_tail_that_starts_on_a_line_start() {
        let data: Vec<u8> = (0..100)
            .flat_map(|i| format!("line {i:04}\n").into_bytes())
            .collect();

        let file = truncated_file(&data, 80);

        assert_eq!(file.tail.as_deref(), Some("line 0098\nline 0099\n"));
    }

    #[test]
    fn truncation_validates_the_character_that_the_tail_cut_splits() {
        // With a limit of 400 the tail window is the last 100 bytes. Put a
        // continuation byte (0xA9) first in that window.
        let file_with = |byte_before_window: u8| {
            let mut data = b"text line\n".repeat(90);
            data.push(byte_before_window);
            data.push(0xA9);
            data.extend(std::iter::repeat_n(b'x', 98));
            data.push(b'\n');
            truncated_file(&data, 400)
        };

        // 0xC3 0xA9 is one valid character: the cut drops its second byte.
        let split_character = file_with(0xC3);
        assert!(!split_character.is_binary);
        let tail = split_character
            .tail
            .expect("tail after the split character");
        assert_eq!(tail, format!("{}\n", "x".repeat(98)));

        // The same byte after an ASCII byte belongs to no character.
        assert!(file_with(b'a').is_binary);
    }

    #[test]
    fn truncated_file_with_binary_bytes_in_the_head_window_or_tail_is_binary() {
        // Text lines, then bytes that are not UTF-8 and hold no line end,
        // inside the first max_file_bytes bytes but after the kept head.
        let mut in_window = b"text line\n".repeat(31);
        in_window.extend(std::iter::repeat_n(0xff, 60));
        in_window.extend(b"text line\n".repeat(100));
        assert!(truncated_file(&in_window, 400).is_binary);

        // A tail that is only UTF-8 continuation bytes.
        let mut in_tail = b"text line\n".repeat(100);
        in_tail.extend(std::iter::repeat_n(0x80, 200));
        assert!(truncated_file(&in_tail, 400).is_binary);
    }

    #[test]
    fn bundle_files_sorted_and_hash_full_file() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_bundle_test_{nanos}"));
        fs::create_dir_all(&root).unwrap();

        let a_path = root.join("a.txt");
        let b_path = root.join("b.txt");
        fs::write(&b_path, "bbb").unwrap();
        fs::write(&a_path, "aaa").unwrap();

        let options = BundleOptions {
            root: root.clone(),
            include: vec!["**/*".to_string()],
            max_file_bytes: 2, // force truncation
            ..BundleOptions::default()
        };

        let bundle = build_bundle("prompt", options).unwrap();
        let paths: Vec<_> = bundle.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["a.txt", "b.txt"]);

        let mut hasher = Sha256::new();
        hasher.update(b"aaa");
        let a_hash = hex::encode(hasher.finalize());
        let file_a = bundle.files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!(file_a.sha256, a_hash);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_limit_keeps_path_order_and_omits_without_placeholder() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("src");
        fs::create_dir_all(&source).unwrap();
        for name in ["d.txt", "c.txt", "b.txt", "a.txt"] {
            fs::write(source.join(name), "x".repeat(600)).unwrap();
        }

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["src/*.txt".to_string()],
                max_total_bytes: 1000,
                ..BundleOptions::default()
            },
        )
        .unwrap();

        let included: Vec<_> = bundle
            .files
            .iter()
            .filter(|file| file.content.is_some())
            .map(|file| file.path.as_str())
            .collect();
        assert_eq!(included, vec!["src/a.txt"]);
        for file in bundle.files.iter().skip(1) {
            assert!(file.content.is_none(), "{}", file.path);
            assert!(file.truncated, "{}", file.path);
            assert!(!file.is_binary, "{}", file.path);
        }
        assert!(bundle.stats.total_bytes <= 1000);
        assert_eq!(bundle.stats.total_bytes, 600);
    }

    #[test]
    fn expand_tilde_expands_home() {
        let home = std::env::var("HOME").unwrap();
        assert_eq!(expand_tilde("~/foo/bar"), format!("{home}/foo/bar"));
        assert_eq!(expand_tilde("~"), home);
        assert_eq!(expand_tilde("foo/bar"), "foo/bar");
        assert_eq!(expand_tilde("/absolute/path"), "/absolute/path");
    }

    #[test]
    fn bundle_includes_literal_path_with_glob_characters() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("app/[id]");
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join("page.tsx"),
            "export default function Page() {}",
        )
        .unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["app/[id]/page.tsx".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].path, "app/[id]/page.tsx");
        assert_eq!(
            bundle.files[0].content.as_deref(),
            Some("export default function Page() {}")
        );
    }

    #[test]
    fn bundle_walks_explicit_hidden_directory() {
        let root = tempfile::tempdir().unwrap();
        let workflows = root.path().join(".github/workflows");
        fs::create_dir_all(&workflows).unwrap();
        fs::write(workflows.join("ci.yml"), "name: CI\n").unwrap();
        fs::write(workflows.join("skip.yml"), "name: Skip\n").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec![".github".to_string()],
                exclude: vec![".github/workflows/skip.yml".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].path, ".github/workflows/ci.yml");
        assert_eq!(bundle.files[0].content.as_deref(), Some("name: CI\n"));
    }

    #[test]
    fn bundle_exclude_prunes_explicit_directory_and_child_of_excluded_parent() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("src/nested")).unwrap();
        fs::write(root.path().join("src/lib.rs"), "lib").unwrap();
        fs::write(root.path().join("src/nested/mod.rs"), "nested").unwrap();
        fs::write(root.path().join("keep.rs"), "keep").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec![
                    "src".to_string(),
                    "src/nested".to_string(),
                    "keep.rs".to_string(),
                ],
                exclude: vec!["src/".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        let paths: Vec<_> = bundle.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["keep.rs"]);
    }

    #[cfg(unix)]
    #[test]
    fn bundle_exclude_holds_for_symlink_name_and_real_name_of_a_folder() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("actual/nested")).unwrap();
        fs::write(root.path().join("actual/lib.rs"), "lib").unwrap();
        fs::write(root.path().join("actual/nested/mod.rs"), "nested").unwrap();
        std::os::unix::fs::symlink(root.path().join("actual"), root.path().join("alias")).unwrap();

        let paths_with_exclude = |exclude: &str| -> Vec<String> {
            let bundle = build_bundle(
                "prompt",
                BundleOptions {
                    root: root.path().to_path_buf(),
                    include: vec!["alias".to_string()],
                    exclude: vec![exclude.to_string()],
                    ..BundleOptions::default()
                },
            )
            .unwrap();
            bundle.files.into_iter().map(|file| file.path).collect()
        };

        assert!(paths_with_exclude("alias/").is_empty());
        assert!(paths_with_exclude("actual/").is_empty());
        assert_eq!(paths_with_exclude("actual/nested/"), vec!["alias/lib.rs"]);
    }

    #[cfg(unix)]
    #[test]
    fn bundle_exclude_holds_when_the_root_is_reached_through_a_symlink() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("checkout");
        fs::create_dir_all(root.join("actual/nested")).unwrap();
        fs::write(root.join("actual/nested/mod.rs"), "nested").unwrap();
        std::os::unix::fs::symlink(root.join("actual"), root.join("alias")).unwrap();
        let entered = temp.path().join("entered");
        std::os::unix::fs::symlink(&root, &entered).unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.clone(),
                include: vec![entered.join("alias/nested").to_string_lossy().to_string()],
                exclude: vec!["alias/".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert!(
            bundle.files.is_empty(),
            "{:?}",
            bundle.files.iter().map(|f| &f.path).collect::<Vec<_>>()
        );
    }

    #[test]
    fn named_folder_takes_hidden_and_ignored_files_and_honors_odd_spellings() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("src/.git")).unwrap();
        fs::write(root.path().join(".gitignore"), "src/gen.txt\n").unwrap();
        fs::write(root.path().join("src/lib.rs"), "lib").unwrap();
        fs::write(root.path().join("src/gen.txt"), "generated").unwrap();
        fs::write(root.path().join("src/.hidden"), "hidden").unwrap();
        fs::write(root.path().join("src/.git/config"), "[remote]").unwrap();

        let paths = |include: &str, exclude: &[&str]| -> Vec<String> {
            let bundle = build_bundle(
                "prompt",
                BundleOptions {
                    root: root.path().to_path_buf(),
                    include: vec![include.to_string()],
                    exclude: exclude.iter().map(|e| e.to_string()).collect(),
                    ..BundleOptions::default()
                },
            )
            .unwrap();
            bundle.files.into_iter().map(|file| file.path).collect()
        };

        assert_eq!(
            paths("src", &[]),
            vec!["src/.hidden", "src/gen.txt", "src/lib.rs"]
        );
        assert_eq!(
            paths("src//", &["src/lib.rs"]),
            vec!["src/.hidden", "src/gen.txt"]
        );
        assert_eq!(
            paths("./src/.", &["src/lib.rs"]),
            vec!["src/.hidden", "src/gen.txt"]
        );
    }

    #[test]
    fn named_folder_inside_git_is_refused() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join(".git/hooks")).unwrap();
        fs::write(root.path().join(".git/config"), "[remote]").unwrap();

        // A folder alias whose target is inside `.git`, here and outside the root.
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir_all(outside.path().join(".git/hooks")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(root.path().join(".git/hooks"), root.path().join("alias")).unwrap();
            symlink(outside.path().join(".git/hooks"), root.path().join("far")).unwrap();
        }
        let aliases: &[&str] = if cfg!(unix) { &["alias", "far"] } else { &[] };

        for include in [".git", ".git/hooks"].iter().chain(aliases) {
            let error = build_bundle(
                "prompt",
                BundleOptions {
                    root: root.path().to_path_buf(),
                    include: vec![include.to_string()],
                    ..BundleOptions::default()
                },
            )
            .unwrap_err();
            assert!(error.to_string().contains("inside .git"), "{error}");
        }
    }

    #[test]
    fn bundle_walks_explicit_directory_outside_root() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let source = outside.path().join("src");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("lib.rs"), "pub fn answer() -> u8 { 42 }\n").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec![outside.path().to_string_lossy().to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert_eq!(bundle.files.len(), 1);
        assert_eq!(
            bundle.files[0].path,
            source.join("lib.rs").to_string_lossy()
        );
        assert_eq!(
            bundle.files[0].content.as_deref(),
            Some("pub fn answer() -> u8 { 42 }\n")
        );
    }

    #[test]
    fn bundle_reports_unmatched_glob_pattern() {
        let root = tempfile::tempdir().unwrap();
        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["nope/*.rs".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert!(bundle.files.is_empty());
        let json = serde_json::to_value(&bundle).unwrap();
        assert_eq!(json["unmatched_patterns"], serde_json::json!(["nope/*.rs"]));
    }

    #[test]
    fn globs_leave_out_ignored_files_and_keep_matched_hidden_ones() {
        let root = tempfile::tempdir().unwrap();
        let files = [
            "ext/src/a.rs",
            "ext/node_modules/dep/index.js",
            "ext/.env.example",
            "ext/.cache/out.log",
            ".github/workflows/ci.yml",
            ".other/ci.yml",
            "private.txt",
            "notes.txt",
            ".hidden.txt",
        ];
        for file in files {
            let path = root.path().join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "x").unwrap();
        }
        fs::create_dir(root.path().join(".git")).unwrap();
        fs::write(root.path().join(".git/config"), "x").unwrap();
        fs::write(
            root.path().join(".gitignore"),
            "node_modules/\nprivate.txt\n*.log\n!.github/\n",
        )
        .unwrap();
        let selected = |pattern: &str| -> Vec<String> {
            build_bundle(
                "prompt",
                BundleOptions {
                    root: root.path().to_path_buf(),
                    include: vec![pattern.to_string()],
                    ..BundleOptions::default()
                },
            )
            .unwrap()
            .files
            .into_iter()
            .map(|file| file.path)
            .collect()
        };

        assert_eq!(selected("ext/**"), ["ext/.env.example", "ext/src/a.rs"]);
        assert_eq!(selected("*.txt"), [".hidden.txt", "notes.txt"]);
        // `*.yml` does not name a hidden folder; the .gitignore lets one in.
        assert_eq!(selected("*.yml"), [".github/workflows/ci.yml"]);
    }

    #[test]
    fn test_has_glob_chars() {
        assert!(has_glob_chars("*.rs"));
        assert!(has_glob_chars("src/**/*.rs"));
        assert!(has_glob_chars("file?.txt"));
        assert!(has_glob_chars("file[0-9].txt"));
        assert!(has_glob_chars("{a,b}.txt"));
        assert!(!has_glob_chars("src/main.rs"));
        assert!(!has_glob_chars("/absolute/path/file.rs"));
        assert!(!has_glob_chars("~/file.rs"));
    }

    #[test]
    fn bundle_includes_absolute_path_file() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_abs_root_{nanos}"));
        let outside = std::env::temp_dir().join(format!("yoetz_abs_outside_{nanos}"));
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let ext_file = outside.join("external.txt");
        fs::write(&ext_file, "external content").unwrap();

        let options = BundleOptions {
            root: root.clone(),
            include: vec![ext_file.to_string_lossy().to_string()],
            ..BundleOptions::default()
        };

        let bundle = build_bundle("prompt", options).unwrap();
        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].path, ext_file.to_string_lossy().to_string());
        assert_eq!(bundle.files[0].content.as_deref(), Some("external content"));

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn bundle_mixes_absolute_and_glob_patterns() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_mix_root_{nanos}"));
        let outside = std::env::temp_dir().join(format!("yoetz_mix_outside_{nanos}"));
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();

        fs::write(root.join("local.txt"), "local").unwrap();
        let ext_file = outside.join("external.txt");
        fs::write(&ext_file, "external").unwrap();

        let options = BundleOptions {
            root: root.clone(),
            include: vec![ext_file.to_string_lossy().to_string(), "*.txt".to_string()],
            ..BundleOptions::default()
        };

        let bundle = build_bundle("prompt", options).unwrap();
        assert_eq!(bundle.files.len(), 2);
        let paths: Vec<_> = bundle.files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"local.txt"));
        assert!(paths.contains(&ext_file.to_string_lossy().as_ref()));

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn bundle_errors_on_missing_absolute_path() {
        let options = BundleOptions {
            include: vec!["/nonexistent/path/to/file.txt".to_string()],
            ..BundleOptions::default()
        };

        let result = build_bundle("prompt", options);
        assert!(result.is_err());
        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("/nonexistent/path/to/file.txt"));
    }

    #[test]
    fn bundle_walks_everything_with_empty_include() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_all_test_{nanos}"));
        fs::create_dir_all(&root).unwrap();

        fs::write(root.join("a.txt"), "aaa").unwrap();
        fs::write(root.join("b.txt"), "bbb").unwrap();

        let options = BundleOptions {
            root: root.clone(),
            include: vec![], // --all mode: no include patterns
            include_all: true,
            ..BundleOptions::default()
        };

        let bundle = build_bundle("prompt", options).unwrap();
        assert_eq!(bundle.files.len(), 2);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_all_skips_git_and_generated_but_literal_wins() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join(".git")).unwrap();
        fs::create_dir_all(root.path().join("src")).unwrap();
        fs::write(root.path().join(".git/config"), "[remote]\n").unwrap();
        fs::write(root.path().join("Cargo.lock"), "lock").unwrap();
        fs::write(root.path().join("app.min.js"), "minified").unwrap();
        fs::write(root.path().join("src/lib.rs"), "pub fn answer() {}\n").unwrap();

        let all = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include_all: true,
                include_hidden: true,
                ..BundleOptions::default()
            },
        )
        .unwrap();
        let paths: Vec<_> = all.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, vec!["src/lib.rs"]);

        let literal = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["Cargo.lock".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();
        assert_eq!(literal.files.len(), 1);
        assert_eq!(literal.files[0].path, "Cargo.lock");
        assert_eq!(literal.files[0].content.as_deref(), Some("lock"));
    }

    #[test]
    fn bundle_all_with_a_named_file_still_skips_the_other_generated_files() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("worktree")).unwrap();
        fs::write(root.path().join("worktree/.git"), "gitdir: /elsewhere\n").unwrap();
        fs::write(root.path().join("worktree/lib.rs"), "lib").unwrap();
        fs::write(root.path().join("Cargo.lock"), "lock").unwrap();
        fs::write(root.path().join("package-lock.json"), "{}").unwrap();
        fs::write(root.path().join("app.min.js"), "minified").unwrap();
        fs::write(root.path().join("data.map"), "not a source map").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["Cargo.lock".to_string()],
                include_all: true,
                include_hidden: true,
                ..BundleOptions::default()
            },
        )
        .unwrap();

        let paths: Vec<_> = bundle.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec!["Cargo.lock", "data.map", "worktree/lib.rs"]);
        assert_eq!(bundle.skipped_generated, 2);
    }

    #[test]
    fn bundle_all_refuses_a_root_inside_git() {
        let repo = tempfile::tempdir().unwrap();
        let hooks = repo.path().join(".git/hooks");
        fs::create_dir_all(&hooks).unwrap();
        fs::write(hooks.join("pre-commit"), "#!/bin/sh\n").unwrap();

        let error = build_bundle(
            "prompt",
            BundleOptions {
                root: hooks,
                include_all: true,
                include_hidden: true,
                ..BundleOptions::default()
            },
        )
        .unwrap_err();

        assert!(error.to_string().contains("inside .git"), "{error}");
    }

    #[test]
    fn bundle_named_directory_never_walks_git() {
        let root = tempfile::tempdir().unwrap();
        let named = root.path().join("vendor");
        fs::create_dir_all(named.join(".git")).unwrap();
        fs::create_dir_all(named.join("src")).unwrap();
        fs::write(named.join(".git/config"), "[remote]\n").unwrap();
        fs::write(named.join("Cargo.lock"), "lock").unwrap();
        fs::write(named.join("src/lib.rs"), "pub fn answer() {}\n").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.path().to_path_buf(),
                include: vec!["vendor".to_string()],
                include_hidden: true,
                ..BundleOptions::default()
            },
        )
        .unwrap();
        let paths: Vec<_> = bundle.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, vec!["vendor/Cargo.lock", "vendor/src/lib.rs"]);
    }

    #[test]
    fn bundle_walks_hidden_paths_when_requested() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_hidden_test_{nanos}"));
        let workflows = root.join(".github/workflows");
        fs::create_dir_all(&workflows).unwrap();

        fs::write(root.join("visible.txt"), "visible").unwrap();
        fs::write(workflows.join("ci.yml"), "name: CI\n").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.clone(),
                include_all: true,
                include_hidden: true,
                ..BundleOptions::default()
            },
        )
        .unwrap();

        let paths: Vec<_> = bundle.files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"visible.txt"));
        assert!(paths.contains(&".github/workflows/ci.yml"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_dedups_same_file_across_direct_and_glob_inputs() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_dedup_test_{nanos}"));
        fs::create_dir_all(&root).unwrap();

        let local = root.join("local.txt");
        fs::write(&local, "local").unwrap();

        let options = BundleOptions {
            root: root.clone(),
            include: vec![local.to_string_lossy().to_string(), "*.txt".to_string()],
            ..BundleOptions::default()
        };

        let bundle = build_bundle("prompt", options).unwrap();
        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.stats.file_count, 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_stats_count_unicode_chars_not_bytes() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_chars_test_{nanos}"));
        fs::create_dir_all(&root).unwrap();

        let file = root.join("unicode.txt");
        fs::write(&file, "a🙂b").unwrap();

        let bundle = build_bundle(
            "🙂",
            BundleOptions {
                root: root.clone(),
                include: vec!["unicode.txt".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert_eq!(bundle.stats.total_bytes, "a🙂b".len());
        assert_eq!(bundle.stats.total_chars, "a🙂b".chars().count());
        assert_eq!(
            bundle.stats.estimated_tokens,
            estimate_tokens("🙂".chars().count() + "a🙂b".chars().count())
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_includes_explicit_relative_ignored_file() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_ignored_literal_{nanos}"));
        let tmp_dir = root.join("tmp");
        fs::create_dir_all(&tmp_dir).unwrap();
        fs::write(root.join(".gitignore"), "tmp/\n").unwrap();
        fs::write(tmp_dir.join("dossier.md"), "generated review dossier").unwrap();

        let bundle = build_bundle(
            "prompt",
            BundleOptions {
                root: root.clone(),
                include: vec!["tmp/dossier.md".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert_eq!(bundle.files.len(), 1);
        assert_eq!(bundle.files[0].path, "tmp/dossier.md");
        assert_eq!(
            bundle.files[0].content.as_deref(),
            Some("generated review dossier")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_errors_on_comma_separated_file_list() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_comma_files_{nanos}"));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();
        fs::write(root.join("b.txt"), "b").unwrap();

        let err = build_bundle(
            "prompt",
            BundleOptions {
                root: root.clone(),
                include: vec!["a.txt,b.txt".to_string()],
                ..BundleOptions::default()
            },
        )
        .unwrap_err();

        assert!(err.to_string().contains("comma-separated file lists"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bundle_allows_prompt_only_without_walking_repo() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("yoetz_prompt_only_{nanos}"));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a.txt"), "aaa").unwrap();

        let bundle = build_bundle(
            "prompt only",
            BundleOptions {
                root: root.clone(),
                ..BundleOptions::default()
            },
        )
        .unwrap();

        assert!(bundle.files.is_empty());
        assert_eq!(bundle.stats.file_count, 0);

        let _ = fs::remove_dir_all(&root);
    }
}
