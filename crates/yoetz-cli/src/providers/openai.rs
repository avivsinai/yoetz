use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose, Engine as _};
use reqwest::multipart::{Form, Part};
use reqwest::{Client, RequestBuilder, Url};
use serde_json::Value;
use std::path::Path;
use tokio::time::{sleep, Duration};

use yoetz_core::media::{MediaInput, MediaMetadata, MediaOutput, MediaSource, MediaType};
use yoetz_core::types::{Incomplete, Usage};

use crate::http::send_json;
use crate::providers::ProviderAuth;

/// Maximum download size for media files (100 MiB).
const MAX_MEDIA_DOWNLOAD_BYTES: usize = 100 * 1024 * 1024;

/// Known OpenAI hosts that are safe to receive bearer tokens.
const OPENAI_ALLOWED_HOSTS: &[&str] = &[
    "api.openai.com",
    "oaidalleapiprodscus.blob.core.windows.net",
];

/// Wildcard suffixes: any host ending with these (including exact match) is allowed.
const OPENAI_ALLOWED_SUFFIXES: &[&str] = &[".oaiusercontent.com"];

/// Returns `true` when `url` points to a known OpenAI-controlled host.
fn is_openai_host(url: &str) -> bool {
    let parsed = match Url::parse(url) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let host = match parsed.host_str() {
        Some(h) => h,
        None => return false,
    };
    // Exact matches
    if OPENAI_ALLOWED_HOSTS.contains(&host) {
        return true;
    }
    // Wildcard suffix matches (e.g. anything.oaiusercontent.com)
    for suffix in OPENAI_ALLOWED_SUFFIXES {
        if host == &suffix[1..] || host.ends_with(suffix) {
            return true;
        }
    }
    false
}

/// Build a GET request, attaching the bearer token **only** if the URL belongs to
/// a known OpenAI host.  This prevents leaking API keys to arbitrary servers whose
/// URLs appear in API response payloads.
fn safe_image_get(client: &Client, url: &str, api_key: &str) -> RequestBuilder {
    let rb = client.get(url);
    if is_openai_host(url) {
        rb.bearer_auth(api_key)
    } else {
        rb
    }
}

/// Download a response body while enforcing [`MAX_MEDIA_DOWNLOAD_BYTES`].
/// Checks `Content-Length` up-front when available and also counts bytes during
/// streaming to guard against servers that lie about (or omit) the header.
async fn download_with_limit(resp: reqwest::Response, url: &str) -> Result<Vec<u8>> {
    download_with_limit_sized(resp, url, MAX_MEDIA_DOWNLOAD_BYTES).await
}

/// Download a response body while enforcing a caller-specified byte limit.
/// Checks `Content-Length` up-front when available and also counts bytes during
/// streaming to guard against servers that lie about (or omit) the header.
async fn download_with_limit_sized(
    resp: reqwest::Response,
    url: &str,
    max_bytes: usize,
) -> Result<Vec<u8>> {
    if let Some(cl) = resp.content_length() {
        if cl as usize > max_bytes {
            return Err(anyhow!(
                "download from {} refused: Content-Length {} exceeds {} byte limit",
                url,
                cl,
                max_bytes
            ));
        }
    }
    let mut buf = Vec::new();
    let mut stream = resp;
    while let Some(chunk) = stream.chunk().await? {
        if buf.len() + chunk.len() > max_bytes {
            return Err(anyhow!(
                "download from {} aborted: exceeded {} byte limit",
                url,
                max_bytes
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

#[derive(Debug, Clone)]
pub struct OpenAITextResult {
    pub content: String,
    pub usage: Usage,
    pub response_id: Option<String>,
    pub incomplete: Option<Incomplete>,
}

#[derive(Debug, Clone)]
pub struct OpenAIMediaResult {
    pub outputs: Vec<MediaOutput>,
    pub usage: Usage,
}

#[derive(Debug, Clone)]
pub struct OpenAIVideoResult {
    pub output: MediaOutput,
    pub usage: Usage,
}

fn responses_text_format(response_format: Value) -> Value {
    if response_format.get("type").and_then(Value::as_str) != Some("json_schema") {
        return response_format;
    }

    let Some(schema) = response_format
        .get("json_schema")
        .and_then(Value::as_object)
    else {
        return response_format;
    };
    let mut format = schema.clone();
    format.insert("type".to_string(), Value::String("json_schema".to_string()));
    Value::Object(format)
}

pub async fn call_responses_vision(
    client: &Client,
    auth: &ProviderAuth,
    prompt: &str,
    model: &str,
    images: &[MediaInput],
    response_format: Option<Value>,
    temperature: Option<f32>,
    effort: Option<&str>,
    max_output_tokens: Option<usize>,
) -> Result<OpenAITextResult> {
    if model.contains("gpt-image") {
        return Err(anyhow!(
            "openai image models are not valid for the Responses API; use a text model"
        ));
    }
    let mut content = Vec::with_capacity(images.len() + 1);
    content.push(serde_json::json!({ "type": "input_text", "text": prompt }));
    for image in images {
        let data_url = image.as_data_url()?;
        content.push(serde_json::json!({
            "type": "input_image",
            "image_url": data_url,
        }));
    }

    let body = build_responses_vision_body(
        model,
        content,
        response_format,
        temperature,
        effort,
        max_output_tokens,
    );

    let url = format!("{}/responses", auth.base_url.trim_end_matches('/'));
    let (resp, _headers) =
        send_json::<Value>(client.post(url).bearer_auth(&auth.api_key).json(&body)).await?;

    let refusal = message_text(&resp, "refusal", "refusal");
    let (content, incomplete) = if refusal.is_empty() {
        (extract_output_text(&resp), incomplete(&resp))
    } else {
        (refusal, Some(Incomplete::Refused))
    };
    Ok(OpenAITextResult {
        content,
        incomplete,
        usage: parse_usage(&resp),
        response_id: resp
            .get("id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    })
}

fn build_responses_vision_body(
    model: &str,
    content: Vec<Value>,
    response_format: Option<Value>,
    temperature: Option<f32>,
    effort: Option<&str>,
    max_output_tokens: Option<usize>,
) -> Value {
    let mut body = serde_json::json!({
        "model": model,
        "input": [{ "role": "user", "content": content }],
    });
    if let Some(temperature) = temperature {
        body["temperature"] = serde_json::json!(temperature);
    }
    if let Some(effort) = effort {
        // As litellm-rust does on the text path: Astra has no none or minimal.
        let astra = model == "gpt-6-astra" || model.starts_with("gpt-6-astra-");
        let effort = match effort {
            "none" | "minimal" if astra => "low",
            other => other,
        };
        body["reasoning"] = serde_json::json!({ "effort": effort });
    }
    if let Some(max) = max_output_tokens {
        body["max_output_tokens"] = serde_json::json!(max);
    }
    if let Some(format) = response_format {
        body["text"] = serde_json::json!({ "format": responses_text_format(format) });
    }

    body
}

pub async fn generate_images(
    client: &Client,
    auth: &ProviderAuth,
    prompt: &str,
    model: &str,
    images: &[MediaInput],
    size: Option<&str>,
    quality: Option<&str>,
    background: Option<&str>,
    n: usize,
    output_dir: &Path,
) -> Result<OpenAIMediaResult> {
    if model.contains("gpt-image") {
        return generate_images_via_images_api(
            client, auth, prompt, model, images, size, quality, background, n, output_dir,
        )
        .await;
    }
    let url = format!("{}/responses", auth.base_url.trim_end_matches('/'));

    let mut tool = serde_json::json!({
        "type": "image_generation",
        "n": n,
    });
    if let Some(size) = size {
        tool["size"] = Value::String(size.to_string());
    }
    if let Some(quality) = quality {
        tool["quality"] = Value::String(quality.to_string());
    }
    if let Some(background) = background {
        tool["background"] = Value::String(background.to_string());
    }

    let input = if images.is_empty() {
        Value::String(prompt.to_string())
    } else {
        let mut content = Vec::with_capacity(images.len() + 1);
        content.push(serde_json::json!({ "type": "input_text", "text": prompt }));
        for image in images {
            let data_url = image.as_data_url()?;
            content.push(serde_json::json!({
                "type": "input_image",
                "image_url": data_url,
            }));
        }
        serde_json::json!([{ "role": "user", "content": content }])
    };

    let body = serde_json::json!({
        "model": model,
        "input": input,
        "tools": [tool],
        "tool_choice": { "type": "image_generation" },
    });

    let (resp, _headers) =
        send_json::<Value>(client.post(url).bearer_auth(&auth.api_key).json(&body)).await?;

    let images = extract_image_payloads(&resp);
    if images.is_empty() {
        return Err(anyhow!("no images returned"));
    }

    let mut outputs = Vec::with_capacity(images.len());
    for (idx, payload) in images.into_iter().enumerate() {
        let filename = format!("image_{idx}.png");
        let path = output_dir.join(filename);
        if let Some(b64) = payload.b64_json {
            let bytes = general_purpose::STANDARD
                .decode(b64)
                .context("decode image base64")?;
            std::fs::write(&path, bytes).with_context(|| format!("write {}", path.display()))?;
        } else if let Some(url) = &payload.url {
            let resp = safe_image_get(client, url, &auth.api_key)
                .send()
                .await?
                .error_for_status()
                .with_context(|| format!("download {}", url))?;
            let bytes = download_with_limit(resp, url).await?;
            std::fs::write(&path, bytes).with_context(|| format!("write {}", path.display()))?;
        } else {
            continue;
        }

        outputs.push(MediaOutput {
            media_type: MediaType::Image,
            path,
            url: payload.url,
            metadata: MediaMetadata {
                width: None,
                height: None,
                duration_secs: None,
                model: model.to_string(),
                revised_prompt: payload.revised_prompt,
            },
        });
    }

    Ok(OpenAIMediaResult {
        outputs,
        usage: parse_usage(&resp),
    })
}

async fn load_media_bytes(client: &Client, media: &MediaInput) -> Result<Vec<u8>> {
    match &media.source {
        MediaSource::Url(url) => {
            let resp = client
                .get(url)
                .send()
                .await?
                .error_for_status()
                .with_context(|| format!("download {}", url))?;
            download_with_limit(resp, url).await
        }
        _ => media.read_bytes(),
    }
}

async fn generate_images_via_images_api(
    client: &Client,
    auth: &ProviderAuth,
    prompt: &str,
    model: &str,
    images: &[MediaInput],
    size: Option<&str>,
    quality: Option<&str>,
    background: Option<&str>,
    n: usize,
    output_dir: &Path,
) -> Result<OpenAIMediaResult> {
    let base = auth.base_url.trim_end_matches('/');
    let (resp, _headers) = if images.is_empty() {
        let mut body = serde_json::json!({
            "model": model,
            "prompt": prompt,
            "n": n,
        });
        if let Some(size) = size {
            body["size"] = Value::String(size.to_string());
        }
        if let Some(quality) = quality {
            body["quality"] = Value::String(quality.to_string());
        }
        if let Some(background) = background {
            body["background"] = Value::String(background.to_string());
        }
        send_json::<Value>(
            client
                .post(format!("{}/images/generations", base))
                .bearer_auth(&auth.api_key)
                .json(&body),
        )
        .await?
    } else {
        let mut form = Form::new()
            .text("model", model.to_string())
            .text("prompt", prompt.to_string())
            .text("n", n.to_string());
        if let Some(size) = size {
            form = form.text("size", size.to_string());
        }
        if let Some(quality) = quality {
            form = form.text("quality", quality.to_string());
        }
        if let Some(background) = background {
            form = form.text("background", background.to_string());
        }
        let field_name = if images.len() > 1 { "image[]" } else { "image" };
        for image in images {
            let bytes = load_media_bytes(client, image).await?;
            let filename = match &image.source {
                yoetz_core::media::MediaSource::File(path) => path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("input.png"),
                _ => "input.png",
            };
            let part = Part::bytes(bytes).file_name(filename.to_string());
            form = form.part(field_name, part);
        }
        send_json::<Value>(
            client
                .post(format!("{}/images/edits", base))
                .bearer_auth(&auth.api_key)
                .multipart(form),
        )
        .await?
    };

    let images = extract_image_payloads(&resp);
    if images.is_empty() {
        return Err(anyhow!("no images returned"));
    }

    let mut outputs = Vec::with_capacity(images.len());
    for (idx, payload) in images.into_iter().enumerate() {
        let filename = format!("image_{idx}.png");
        let path = output_dir.join(filename);

        if let Some(b64) = payload.b64_json.as_ref() {
            let bytes = general_purpose::STANDARD
                .decode(b64.as_bytes())
                .context("decode image base64")?;
            std::fs::write(&path, bytes).with_context(|| format!("write {}", path.display()))?;
        } else if let Some(url) = &payload.url {
            let resp = safe_image_get(client, url, &auth.api_key)
                .send()
                .await?
                .error_for_status()
                .with_context(|| format!("download {}", url))?;
            let bytes = download_with_limit(resp, url).await?;
            std::fs::write(&path, bytes).with_context(|| format!("write {}", path.display()))?;
        } else {
            continue;
        }

        outputs.push(MediaOutput {
            media_type: MediaType::Image,
            path,
            url: payload.url,
            metadata: MediaMetadata {
                width: None,
                height: None,
                duration_secs: None,
                model: model.to_string(),
                revised_prompt: payload.revised_prompt,
            },
        });
    }

    Ok(OpenAIMediaResult {
        outputs,
        usage: parse_usage(&resp),
    })
}

pub async fn generate_video_sora(
    client: &Client,
    auth: &ProviderAuth,
    prompt: &str,
    model: &str,
    seconds: Option<u32>,
    size: Option<&str>,
    input_reference: Option<&MediaInput>,
    output_path: &Path,
) -> Result<OpenAIVideoResult> {
    let url = format!("{}/videos", auth.base_url.trim_end_matches('/'));

    let mut form = Form::new()
        .text("model", model.to_string())
        .text("prompt", prompt.to_string());

    if let Some(seconds) = seconds {
        form = form.text("seconds", seconds.to_string());
    }
    if let Some(size) = size {
        form = form.text("size", size.to_string());
    }

    if let Some(reference) = input_reference {
        let bytes = load_media_bytes(client, reference).await?;
        let filename = match &reference.source {
            yoetz_core::media::MediaSource::File(path) => path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("reference.png"),
            _ => "reference.png",
        };
        let part = Part::bytes(bytes).file_name(filename.to_string());
        form = form.part("input_reference", part);
    }

    let (resp, _headers) =
        send_json::<Value>(client.post(url).bearer_auth(&auth.api_key).multipart(form)).await?;
    let initial_usage = parse_usage(&resp);

    let video_id = resp
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing video id"))?;

    let status_url = format!(
        "{}/videos/{}",
        auth.base_url.trim_end_matches('/'),
        video_id
    );

    let mut attempts = 0u32;
    let final_usage = loop {
        let (status_resp, _headers) =
            send_json::<Value>(client.get(&status_url).bearer_auth(&auth.api_key)).await?;
        let status = status_resp
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        match status {
            "completed" => break parse_usage(&status_resp),
            "failed" => {
                let msg = status_resp
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("video generation failed");
                return Err(anyhow!(msg.to_string()));
            }
            _ => {
                attempts += 1;
                if attempts > 120 {
                    return Err(anyhow!("timed out waiting for video"));
                }
                sleep(Duration::from_secs(5)).await;
            }
        }
    };

    let content_url = format!(
        "{}/videos/{}/content",
        auth.base_url.trim_end_matches('/'),
        video_id
    );

    // Maximum download size for video files (500 MiB).
    const MAX_VIDEO_DOWNLOAD_BYTES: usize = 500 * 1024 * 1024;

    let resp = client
        .get(&content_url)
        .bearer_auth(&auth.api_key)
        .send()
        .await?
        .error_for_status()
        .with_context(|| format!("download video from {}", content_url))?;

    let bytes = download_with_limit_sized(resp, &content_url, MAX_VIDEO_DOWNLOAD_BYTES).await?;

    std::fs::write(output_path, &bytes)
        .with_context(|| format!("write {}", output_path.display()))?;

    Ok(OpenAIVideoResult {
        output: MediaOutput {
            media_type: MediaType::Video,
            path: output_path.to_path_buf(),
            url: None,
            metadata: MediaMetadata {
                width: None,
                height: None,
                duration_secs: seconds.map(|s| s as f32),
                model: model.to_string(),
                revised_prompt: None,
            },
        },
        usage: fill_missing_usage(final_usage, initial_usage),
    })
}

fn extract_output_text(resp: &Value) -> String {
    if let Some(text) = resp.get("output_text").and_then(|v| v.as_str()) {
        return text.to_string();
    }
    message_text(resp, "output_text", "text")
}

fn incomplete(resp: &Value) -> Option<Incomplete> {
    if resp.get("status")?.as_str()? != "incomplete" {
        return None;
    }
    let reason = resp
        .pointer("/incomplete_details/reason")
        .and_then(Value::as_str);
    Some(if reason == Some("content_filter") {
        Incomplete::Refused
    } else {
        Incomplete::Truncated
    })
}

/// Join `field` of every message part of type `kind`.
fn message_text(resp: &Value, kind: &str, field: &str) -> String {
    let mut out = String::new();
    if let Some(output) = resp.get("output").and_then(|v| v.as_array()) {
        for item in output {
            if item.get("type").and_then(|v| v.as_str()) == Some("message") {
                if let Some(content) = item.get("content").and_then(|v| v.as_array()) {
                    for part in content {
                        if part.get("type").and_then(|v| v.as_str()) == Some(kind) {
                            if let Some(text) = part.get(field).and_then(|v| v.as_str()) {
                                out.push_str(text);
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

fn parse_usage(resp: &Value) -> Usage {
    let usage = resp.get("usage").and_then(|v| v.as_object());
    if let Some(usage) = usage {
        let cost_usd = usage
            .get("cost")
            .and_then(|v| v.as_f64())
            .or_else(|| usage.get("cost").and_then(|v| v.as_str())?.parse().ok());
        Usage {
            input_tokens: usage.get("input_tokens").and_then(|v| v.as_u64()),
            output_tokens: usage.get("output_tokens").and_then(|v| v.as_u64()),
            thoughts_tokens: None,
            total_tokens: usage.get("total_tokens").and_then(|v| v.as_u64()),
            cost_usd,
        }
    } else {
        Usage::default()
    }
}

fn fill_missing_usage(mut usage: Usage, fallback: Usage) -> Usage {
    if usage.input_tokens.is_none() {
        usage.input_tokens = fallback.input_tokens;
    }
    if usage.output_tokens.is_none() {
        usage.output_tokens = fallback.output_tokens;
    }
    if usage.thoughts_tokens.is_none() {
        usage.thoughts_tokens = fallback.thoughts_tokens;
    }
    if usage.total_tokens.is_none() {
        usage.total_tokens = fallback.total_tokens;
    }
    if usage.cost_usd.is_none() {
        usage.cost_usd = fallback.cost_usd;
    }
    usage
}

struct ImagePayload {
    b64_json: Option<String>,
    url: Option<String>,
    revised_prompt: Option<String>,
}

fn extract_image_payloads(resp: &Value) -> Vec<ImagePayload> {
    let mut images = Vec::new();

    if let Some(data) = resp.get("data").and_then(|v| v.as_array()) {
        for item in data {
            images.push(ImagePayload {
                b64_json: item
                    .get("b64_json")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                url: item
                    .get("url")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                revised_prompt: item
                    .get("revised_prompt")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
            });
        }
        if !images.is_empty() {
            return images;
        }
    }

    if let Some(output) = resp.get("output").and_then(|v| v.as_array()) {
        for item in output {
            if item.get("type").and_then(|v| v.as_str()) == Some("image_generation_call") {
                let revised_prompt = item
                    .get("revised_prompt")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                if let Some(result) = item.get("result") {
                    if let Some(b64) = result.as_str() {
                        images.push(ImagePayload {
                            b64_json: Some(b64.to_string()),
                            url: None,
                            revised_prompt: revised_prompt.clone(),
                        });
                        continue;
                    }
                    if let Some(obj) = result.as_object() {
                        let b64 = obj
                            .get("b64_json")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        let url = obj
                            .get("url")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        images.push(ImagePayload {
                            b64_json: b64,
                            url,
                            revised_prompt: revised_prompt.clone(),
                        });
                        continue;
                    }
                }
            }
            if item.get("type").and_then(|v| v.as_str()) == Some("message") {
                if let Some(parts) = item.get("content").and_then(|v| v.as_array()) {
                    for part in parts {
                        if part.get("type").and_then(|v| v.as_str()) == Some("output_image") {
                            let b64 = part
                                .get("image_base64")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let url = part
                                .get("image_url")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            images.push(ImagePayload {
                                b64_json: b64,
                                url,
                                revised_prompt: None,
                            });
                        }
                    }
                }
            }
        }
    }

    images
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extract_output_text_reads_message_parts() {
        let resp = json!({
            "output": [
                {"type": "message", "content": [{"type": "output_text", "text": "hello"}]}
            ]
        });
        assert_eq!(extract_output_text(&resp), "hello");
    }

    #[test]
    fn extract_image_payloads_from_generation_call() {
        let resp = json!({
            "output": [
                {
                    "type": "image_generation_call",
                    "revised_prompt": "test",
                    "result": {"b64_json": "dGVzdA=="}
                }
            ]
        });
        let images = extract_image_payloads(&resp);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].b64_json.as_deref(), Some("dGVzdA=="));
        assert_eq!(images[0].revised_prompt.as_deref(), Some("test"));
    }

    #[test]
    fn is_openai_host_known_hosts() {
        assert!(is_openai_host("https://api.openai.com/v1/images"));
        assert!(is_openai_host(
            "https://oaidalleapiprodscus.blob.core.windows.net/img/abc.png"
        ));
    }

    #[test]
    fn is_openai_host_wildcard_suffix() {
        // Subdomain of oaiusercontent.com
        assert!(is_openai_host(
            "https://files.oaiusercontent.com/file-abc123?se=2024"
        ));
        // Bare oaiusercontent.com (exact match on the suffix minus the dot)
        assert!(is_openai_host("https://oaiusercontent.com/file.png"));
    }

    #[test]
    fn is_openai_host_rejects_unknown() {
        assert!(!is_openai_host("https://evil.com/img.png"));
        assert!(!is_openai_host("https://example.org/something"));
        assert!(!is_openai_host("http://localhost:8080/test"));
    }

    #[test]
    fn is_openai_host_rejects_spoofing() {
        // Subdomain spoofing: attacker owns evil-api.openai.com.evil.com
        assert!(!is_openai_host("https://api.openai.com.evil.com/steal"));
        // Suffix spoofing: not-oaiusercontent.com
        assert!(!is_openai_host("https://not-oaiusercontent.com/file.png"));
        // Path spoofing
        assert!(!is_openai_host("https://evil.com/api.openai.com"));
        // Invalid URL
        assert!(!is_openai_host("not-a-url"));
    }

    #[test]
    fn fill_missing_usage_keeps_primary_values() {
        let usage = fill_missing_usage(
            Usage {
                input_tokens: Some(10),
                output_tokens: None,
                thoughts_tokens: None,
                total_tokens: None,
                cost_usd: None,
            },
            Usage {
                input_tokens: Some(1),
                output_tokens: Some(2),
                thoughts_tokens: Some(3),
                total_tokens: Some(4),
                cost_usd: Some(5.0),
            },
        );
        assert_eq!(usage.input_tokens, Some(10));
        assert_eq!(usage.output_tokens, Some(2));
        assert_eq!(usage.thoughts_tokens, Some(3));
        assert_eq!(usage.total_tokens, Some(4));
        assert_eq!(usage.cost_usd, Some(5.0));
    }

    #[test]
    fn responses_body_uses_text_format_and_sends_only_set_controls() {
        let body = build_responses_vision_body(
            "gpt-6-astra",
            vec![json!({"type":"input_text","text":"hi"})],
            Some(json!({
            "type": "json_schema",
            "json_schema": {
                "name": "answer",
                "schema": {"type": "object"},
                "strict": true
            }
            })),
            None,
            Some("xhigh"),
            None,
        );
        assert!(body.get("temperature").is_none());
        assert_eq!(body["reasoning"]["effort"], "xhigh");
        assert!(body.get("response_format").is_none());
        assert_eq!(body["text"]["format"]["name"], "answer");
        assert_eq!(body["text"]["format"]["schema"]["type"], "object");
        assert_eq!(body["text"]["format"]["strict"], true);
        assert_eq!(body["text"]["format"]["type"], "json_schema");

        let other = build_responses_vision_body("gpt-5.5", vec![], None, Some(0.1), None, None);
        assert!((other["temperature"].as_f64().unwrap() - 0.1).abs() < 1e-6);
        assert!(other.get("reasoning").is_none());
    }
}
