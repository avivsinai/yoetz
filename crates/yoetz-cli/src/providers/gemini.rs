use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose, Engine as _};
use reqwest::{Client, Url};
use serde_json::Value;
use std::path::Path;
use tokio::time::{sleep, Duration};

use yoetz_core::media::{MediaInput, MediaMetadata, MediaOutput, MediaSource, MediaType};
use yoetz_core::types::{Incomplete, Usage};

use crate::http::send_json;
use crate::providers::ProviderAuth;

const INLINE_LIMIT_BYTES: u64 = 20 * 1024 * 1024;

pub(crate) fn build_client(timeout: Duration) -> Result<Client> {
    Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .context("build Gemini HTTP client")
}

fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "[::1]"
}

pub(crate) fn validate_base_url(base_url: &str) -> Result<Url> {
    let parsed = Url::parse(base_url).context("invalid Gemini base URL")?;
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("Gemini base URL must include a host"))?;
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && is_loopback_host(host)) {
        return Err(anyhow!(
            "Gemini base URL must use HTTPS (loopback HTTP is allowed for local tests and proxies)"
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(anyhow!("Gemini base URL must not contain credentials"));
    }
    Ok(parsed)
}

fn validate_gemini_url(url: &str, base_url: &str, purpose: &str) -> Result<()> {
    validate_base_url(base_url)?;
    let parsed = Url::parse(url).context("invalid Gemini request URL")?;
    let secure = parsed.scheme() == "https"
        || (parsed.scheme() == "http" && parsed.host_str().is_some_and(is_loopback_host));
    let base = Url::parse(base_url).context("invalid Gemini base URL")?;
    let same_origin = parsed.scheme() == base.scheme()
        && parsed.host_str() == base.host_str()
        && parsed.port_or_known_default() == base.port_or_known_default();
    if secure && same_origin {
        return Ok(());
    }
    Err(anyhow!(
        "refusing to {purpose} from untrusted Gemini URL `{url}` (base host `{}`)",
        Url::parse(base_url)
            .ok()
            .and_then(|parsed| parsed.host_str().map(str::to_owned))
            .unwrap_or_else(|| "<invalid>".to_string())
    ))
}

#[derive(Debug, Clone)]
pub struct GeminiTextResult {
    pub content: String,
    pub usage: Usage,
    pub incomplete: Option<Incomplete>,
    pub raw: Value,
}

#[derive(Debug, Clone)]
pub struct GeminiVideoResult {
    pub output: MediaOutput,
    pub usage: Usage,
}

pub async fn generate_content(
    client: &Client,
    auth: &ProviderAuth,
    prompt: &str,
    model: &str,
    images: &[MediaInput],
    video: Option<&MediaInput>,
    temperature: Option<f32>,
    effort: Option<&str>,
    max_output_tokens: Option<usize>,
) -> Result<GeminiTextResult> {
    validate_base_url(&auth.base_url)?;
    let mut parts = Vec::with_capacity(images.len() + 2);
    parts.push(serde_json::json!({ "text": prompt }));

    for image in images {
        parts.push(media_part(client, auth, image).await?);
    }
    if let Some(video) = video {
        parts.push(media_part(client, auth, video).await?);
    }

    let mut gen_config = serde_json::json!({});
    if let Some(temperature) = temperature {
        gen_config["temperature"] = serde_json::json!(temperature);
    }
    if let Some(effort) = effort {
        gen_config["thinkingConfig"] = thinking_config(model, effort);
    }
    if let Some(max) = max_output_tokens {
        gen_config["maxOutputTokens"] = serde_json::json!(max);
    }
    let body = serde_json::json!({
        "contents": [{ "role": "user", "parts": parts }],
        "generationConfig": gen_config
    });

    let url = format!(
        "{}/models/{}:generateContent",
        auth.base_url.trim_end_matches('/'),
        model
    );

    let (resp, _headers) = send_json::<Value>(
        client
            .post(url)
            .header("x-goog-api-key", &auth.api_key)
            .json(&body),
    )
    .await?;

    Ok(GeminiTextResult {
        content: extract_text(&resp)?,
        usage: parse_usage(&resp),
        incomplete: incomplete(&resp),
        raw: resp,
    })
}

/// The same mapping as litellm-rust uses on the text path: Gemini 1.x and
/// 2.x take a token budget, newer models a thinking level, with `LOW` as the
/// lowest level every Gemini 3 model accepts. The API rejects a level the
/// model does not support.
fn thinking_config(model: &str, effort: &str) -> Value {
    let name = model.rsplit('/').next().unwrap_or(model);
    if name.starts_with("gemini-1") || name.starts_with("gemini-2") {
        let budget = match effort {
            "none" if name.contains("2.5-pro") => 128,
            "none" => 0,
            "minimal" => 128,
            "low" => 1024,
            "medium" => 2048,
            _ => 4096,
        };
        return serde_json::json!({ "thinkingBudget": budget });
    }
    let level = match effort {
        "none" | "minimal" => "LOW",
        other => &other.to_ascii_uppercase(),
    };
    serde_json::json!({ "thinkingLevel": level })
}

pub async fn generate_video_veo(
    client: &Client,
    auth: &ProviderAuth,
    prompt: &str,
    model: &str,
    reference_images: &[MediaInput],
    duration_secs: Option<u32>,
    aspect_ratio: Option<&str>,
    resolution: Option<&str>,
    negative_prompt: Option<&str>,
    output_path: &Path,
) -> Result<GeminiVideoResult> {
    validate_base_url(&auth.base_url)?;
    let mut parameters = serde_json::json!({});
    if let Some(duration) = duration_secs {
        parameters["durationSeconds"] = Value::from(duration as i64);
    }
    if let Some(aspect) = aspect_ratio {
        parameters["aspectRatio"] = Value::String(aspect.to_string());
    }
    if let Some(resolution) = resolution {
        parameters["resolution"] = Value::String(resolution.to_string());
    }
    if let Some(negative) = negative_prompt {
        parameters["negativePrompt"] = Value::String(negative.to_string());
    }

    if !reference_images.is_empty() {
        let mut refs = Vec::with_capacity(reference_images.len());
        for image in reference_images {
            let payload = veo_image_payload(client, auth, image).await?;
            refs.push(serde_json::json!({ "image": payload }));
        }
        parameters["referenceImages"] = Value::Array(refs);
    }

    let instance = serde_json::json!({ "prompt": prompt });
    let body = serde_json::json!({
        "instances": [instance],
        "parameters": parameters,
    });

    let url = format!(
        "{}/models/{}:predictLongRunning",
        auth.base_url.trim_end_matches('/'),
        model
    );

    let (resp, _headers) = send_json::<Value>(
        client
            .post(url)
            .header("x-goog-api-key", &auth.api_key)
            .json(&body),
    )
    .await?;

    let op_name = resp
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing operation name"))?;

    let op_url = if op_name.starts_with("http") {
        op_name.to_string()
    } else {
        format!("{}/{}", auth.base_url.trim_end_matches('/'), op_name)
    };
    validate_gemini_url(&op_url, &auth.base_url, "poll operation status")?;

    let mut attempts = 0u32;
    let response = loop {
        let (op_resp, _headers) =
            send_json::<Value>(client.get(&op_url).header("x-goog-api-key", &auth.api_key)).await?;
        if op_resp.get("done").and_then(|v| v.as_bool()) == Some(true) {
            break op_resp;
        }
        attempts += 1;
        if attempts > 240 {
            return Err(anyhow!("timed out waiting for video"));
        }
        sleep(Duration::from_secs(5)).await;
    };

    if let Some(error) = response.get("error") {
        return Err(anyhow!("video generation failed: {error}"));
    }

    let uri =
        extract_video_uri(&response).ok_or_else(|| anyhow!("missing video uri in response"))?;
    validate_generated_video_download_uri(&uri, &auth.base_url)?;

    // Maximum download size for video files (500 MiB).
    const MAX_VIDEO_DOWNLOAD_BYTES: usize = 500 * 1024 * 1024;

    let bytes = download_video(client, auth, &uri, MAX_VIDEO_DOWNLOAD_BYTES).await?;

    std::fs::write(output_path, &bytes)
        .with_context(|| format!("write {}", output_path.display()))?;

    Ok(GeminiVideoResult {
        output: MediaOutput {
            media_type: MediaType::Video,
            path: output_path.to_path_buf(),
            url: Some(uri),
            metadata: MediaMetadata {
                width: None,
                height: None,
                duration_secs: duration_secs.map(|d| d as f32),
                model: model.to_string(),
                revised_prompt: None,
            },
        },
        usage: parse_usage(&response),
    })
}

async fn media_part(client: &Client, auth: &ProviderAuth, media: &MediaInput) -> Result<Value> {
    match &media.source {
        MediaSource::Url(url) => Ok(serde_json::json!({
            "file_data": {
                "mime_type": media.mime_type,
                "file_uri": url,
            }
        })),
        MediaSource::FileApiId { id, .. } => Ok(serde_json::json!({
            "file_data": {
                "mime_type": media.mime_type,
                "file_uri": id,
            }
        })),
        MediaSource::Base64 { data, mime } => Ok(serde_json::json!({
            "inline_data": {
                "mime_type": mime,
                "data": data,
            }
        })),
        MediaSource::File(path) => {
            let size = media.size_bytes.unwrap_or(0);
            if size > INLINE_LIMIT_BYTES {
                let bytes =
                    std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
                let file = upload_file(client, auth, path, &media.mime_type, bytes).await?;
                Ok(serde_json::json!({
                    "file_data": {
                        "mime_type": media.mime_type,
                        "file_uri": file,
                    }
                }))
            } else {
                let bytes =
                    std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
                let b64 = general_purpose::STANDARD.encode(bytes);
                Ok(serde_json::json!({
                    "inline_data": {
                        "mime_type": media.mime_type,
                        "data": b64,
                    }
                }))
            }
        }
    }
}

async fn veo_image_payload(
    client: &Client,
    auth: &ProviderAuth,
    media: &MediaInput,
) -> Result<Value> {
    match &media.source {
        MediaSource::Url(url) => Ok(serde_json::json!({
            "fileUri": url,
            "mimeType": media.mime_type,
        })),
        MediaSource::FileApiId { id, .. } => Ok(serde_json::json!({
            "fileUri": id,
            "mimeType": media.mime_type,
        })),
        MediaSource::Base64 { data, mime } => Ok(serde_json::json!({
            "inlineData": {
                "data": data,
                "mimeType": mime,
            }
        })),
        MediaSource::File(path) => {
            let size = media.size_bytes.unwrap_or(0);
            if size > INLINE_LIMIT_BYTES {
                let bytes =
                    std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
                let file = upload_file(client, auth, path, &media.mime_type, bytes).await?;
                Ok(serde_json::json!({
                    "fileUri": file,
                    "mimeType": media.mime_type,
                }))
            } else {
                let bytes =
                    std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
                let b64 = general_purpose::STANDARD.encode(bytes);
                Ok(serde_json::json!({
                    "inlineData": {
                        "data": b64,
                        "mimeType": media.mime_type,
                    }
                }))
            }
        }
    }
}

async fn upload_file(
    client: &Client,
    auth: &ProviderAuth,
    path: &Path,
    mime_type: &str,
    bytes: Vec<u8>,
) -> Result<String> {
    let base_root = auth
        .base_url
        .trim_end_matches('/')
        .trim_end_matches("/v1beta");
    validate_base_url(&auth.base_url)?;
    let start_url = format!("{}/upload/v1beta/files", base_root);
    validate_gemini_url(&start_url, &auth.base_url, "start file upload")?;
    let display_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("upload");

    let start_resp = client
        .post(start_url)
        .header("x-goog-api-key", &auth.api_key)
        .header("X-Goog-Upload-Protocol", "resumable")
        .header("X-Goog-Upload-Command", "start")
        .header("X-Goog-Upload-Header-Content-Type", mime_type)
        .header(
            "X-Goog-Upload-Header-Content-Length",
            bytes.len().to_string(),
        )
        .json(&serde_json::json!({ "file": { "display_name": display_name } }))
        .send()
        .await?;

    let status = start_resp.status();
    let headers = start_resp.headers().clone();
    if !status.is_success() {
        let text = start_resp.text().await.unwrap_or_default();
        return Err(anyhow!("upload start failed {}: {}", status.as_u16(), text));
    }

    let upload_url = headers
        .get("x-goog-upload-url")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| anyhow!("missing upload url"))?
        .to_string();
    validate_gemini_url(&upload_url, &auth.base_url, "upload file content")?;

    let (resp, _headers) = send_json::<Value>(
        client
            .post(upload_url)
            .header("x-goog-api-key", &auth.api_key)
            .header("X-Goog-Upload-Command", "upload, finalize")
            .header("X-Goog-Upload-Offset", "0")
            .body(bytes),
    )
    .await?;

    let file = resp.get("file").unwrap_or(&resp);
    let uri = file
        .get("uri")
        .and_then(|v| v.as_str())
        .or_else(|| file.get("file_uri").and_then(|v| v.as_str()))
        .ok_or_else(|| anyhow!("missing file uri"))?;

    Ok(uri.to_string())
}

/// Download a response body while enforcing a caller-specified byte limit.
/// Checks `Content-Length` up-front when available and also counts bytes during
/// streaming to guard against servers that lie about (or omit) the header.
fn require_success(response: reqwest::Response, uri: &str) -> Result<reqwest::Response> {
    if !response.status().is_success() {
        return Err(anyhow!(
            "download video from {uri} returned HTTP {}",
            response.status()
        ));
    }
    Ok(response)
}

fn validate_video_redirect(current: &Url, next: &Url) -> Result<()> {
    let local_redirect = current.scheme() == "http"
        && current.host_str().is_some_and(is_loopback_host)
        && next.host_str().is_some_and(is_loopback_host);
    if next.scheme() != "https" && !(next.scheme() == "http" && local_redirect) {
        return Err(anyhow!(
            "video download redirect requires HTTPS except between loopback URLs"
        ));
    }
    Ok(())
}

async fn download_video(
    client: &Client,
    auth: &ProviderAuth,
    uri: &str,
    max_bytes: usize,
) -> Result<Vec<u8>> {
    let mut current = Url::parse(uri).context("parse video download URL")?;
    for redirect in 0..=5 {
        let request = client.get(current.clone());
        let response = if redirect == 0 {
            request
                .header("x-goog-api-key", &auth.api_key)
                .send()
                .await
                .map_err(|error| error.without_url())?
        } else {
            request.send().await.map_err(|error| error.without_url())?
        };
        if response.status().is_redirection() {
            if redirect == 5 {
                return Err(anyhow!("video download exceeded five redirects"));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .ok_or_else(|| anyhow!("video download redirect has no Location"))?;
            let next = current
                .join(location.to_str().context("non-UTF-8 video redirect")?)
                .context("resolve video download redirect")?;
            validate_video_redirect(&current, &next)?;
            if !next.username().is_empty() || next.password().is_some() {
                return Err(anyhow!(
                    "video download redirect must not contain credentials"
                ));
            }
            current = next;
            continue;
        }
        let response = require_success(response, "video URL")?;
        return download_with_limit(response, "video URL", max_bytes).await;
    }
    unreachable!("redirect loop always returns")
}

async fn download_with_limit(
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
    while let Some(chunk) = stream.chunk().await.map_err(|error| error.without_url())? {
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

fn is_blocking_finish(reason: &str) -> bool {
    matches!(
        reason,
        "SAFETY"
            | "RECITATION"
            | "PROHIBITED_CONTENT"
            | "BLOCKLIST"
            | "SPII"
            | "OTHER"
            | "ESCALATION"
    )
}

fn incomplete(resp: &Value) -> Option<Incomplete> {
    match resp.pointer("/candidates/0/finishReason")?.as_str()? {
        "MAX_TOKENS" => Some(Incomplete::Truncated),
        reason if is_blocking_finish(reason) => Some(Incomplete::Refused),
        _ => None,
    }
}

fn extract_text(resp: &Value) -> Result<String> {
    if let Some(candidates) = resp.get("candidates").and_then(|v| v.as_array()) {
        if let Some(first) = candidates.first() {
            if let Some(parts) = first
                .get("content")
                .and_then(|v| v.get("parts"))
                .and_then(|v| v.as_array())
            {
                let mut text = String::new();
                for part in parts {
                    if part.get("thought").and_then(|v| v.as_bool()) == Some(true) {
                        continue;
                    }
                    if let Some(piece) = part.get("text").and_then(|v| v.as_str()) {
                        text.push_str(piece);
                    }
                }
                if !text.is_empty() {
                    return Ok(text);
                }
            }
        }
    }
    let feedback = resp.get("promptFeedback");
    let reason = feedback
        .and_then(|value| value.get("blockReason"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let message = feedback
        .and_then(|value| value.get("blockReasonMessage"))
        .and_then(Value::as_str);
    if let Some(reason) = reason {
        return Err(anyhow!(
            "Gemini blocked the prompt ({reason}){}",
            message
                .filter(|value| !value.is_empty())
                .map(|value| format!(": {value}"))
                .unwrap_or_default()
        ));
    }

    if let Some(reason) = resp
        .pointer("/candidates/0/finishReason")
        .and_then(Value::as_str)
        .filter(|reason| is_blocking_finish(reason))
    {
        return Err(anyhow!(
            "Gemini blocked the response ({reason}) without visible text"
        ));
    }

    Ok(String::new())
}

fn parse_usage(resp: &Value) -> Usage {
    if let Some(meta) = resp
        .get("usageMetadata")
        .and_then(|v| v.as_object())
        .or_else(|| {
            resp.get("response")
                .and_then(|v| v.get("usageMetadata"))
                .and_then(|v| v.as_object())
        })
    {
        return Usage {
            input_tokens: meta.get("promptTokenCount").and_then(|v| v.as_u64()),
            output_tokens: meta.get("candidatesTokenCount").and_then(|v| v.as_u64()),
            thoughts_tokens: meta.get("thoughtsTokenCount").and_then(|v| v.as_u64()),
            total_tokens: meta.get("totalTokenCount").and_then(|v| v.as_u64()),
            cost_usd: None,
        };
    }
    Usage::default()
}

fn extract_video_uri(resp: &Value) -> Option<String> {
    let response = resp.get("response")?;

    if let Some(uri) = response
        .pointer("/generateVideoResponse/generatedSamples/0/video/uri")
        .and_then(|v| v.as_str())
    {
        return Some(uri.to_string());
    }

    if let Some(uri) = response
        .pointer("/generatedVideos/0/uri")
        .and_then(|v| v.as_str())
    {
        return Some(uri.to_string());
    }

    if let Some(uri) = response.pointer("/videos/0/uri").and_then(|v| v.as_str()) {
        return Some(uri.to_string());
    }

    None
}

fn validate_generated_video_download_uri(uri: &str, base_url: &str) -> Result<()> {
    if uri.starts_with("gs://") {
        return Err(anyhow!(
            "video is stored in GCS at {uri}; yoetz cannot download gs:// URIs without GCS credentials. Download with gsutil or gcloud and retry"
        ));
    }
    validate_gemini_url(uri, base_url, "download generated video")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn gemini_transport_requires_https_except_loopback() {
        for base in [
            "https://generativelanguage.googleapis.com/v1beta",
            "http://127.0.0.1:1234/v1beta",
            "http://localhost:1234/v1beta",
            "http://[::1]:1234/v1beta",
        ] {
            validate_base_url(base).unwrap();
        }
        for base in [
            "http://generativelanguage.googleapis.com/v1beta",
            "http://example.com/v1beta",
            "ftp://127.0.0.1/v1beta",
        ] {
            assert!(validate_base_url(base).is_err(), "accepted {base}");
        }
    }

    #[test]
    fn gemini_upload_url_cannot_downgrade_to_http() {
        let err = validate_gemini_url(
            "http://generativelanguage.googleapis.com/upload/v1beta/files/123",
            "https://generativelanguage.googleapis.com/v1beta",
            "upload file content",
        )
        .unwrap_err();
        assert!(err.to_string().contains("untrusted Gemini URL"));
    }

    #[tokio::test]
    async fn gemini_upload_uses_header_not_query() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for response in [
                "HTTP/1.1 200 OK\r\nx-goog-upload-url: http://UPLOAD_URL/upload/123\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 39\r\nConnection: close\r\n\r\n{\"file\":{\"uri\":\"https://files.test/1\"}}",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0_u8; 4096];
                loop {
                    let count = stream.read(&mut chunk).unwrap();
                    if count == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&chunk[..count]);
                    let text = String::from_utf8_lossy(&bytes);
                    if text.find("\r\n\r\n").is_some_and(|end| {
                        let headers = &text[..end];
                        let length = headers
                            .lines()
                            .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length: ").map(str::to_string))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        bytes.len() >= end + 4 + length
                    }) {
                        break;
                    }
                }
                requests.push(String::from_utf8(bytes).unwrap());
                stream
                    .write_all(response.replace("UPLOAD_URL", &address.to_string()).as_bytes())
                    .unwrap();
            }
            requests
        });
        let client = build_client(Duration::from_secs(5)).unwrap();
        let auth = ProviderAuth {
            base_url: format!("http://{address}/v1beta"),
            api_key: "dummy-test-key".to_string(),
        };
        let uri = upload_file(
            &client,
            &auth,
            Path::new("dummy.txt"),
            "text/plain",
            b"hello".to_vec(),
        )
        .await
        .unwrap();
        assert_eq!(uri, "https://files.test/1");
        for request in server.join().unwrap() {
            let lower = request.to_ascii_lowercase();
            assert!(lower.contains("x-goog-api-key: dummy-test-key"));
            assert!(!request.lines().next().unwrap().contains("key="));
            assert!(!request.lines().next().unwrap().contains("dummy-test-key"));
        }
    }

    fn read_fixture_request(stream: &mut std::net::TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut request = Vec::new();
        let mut chunk = [0_u8; 4096];
        let mut expected_len = None;
        loop {
            let count = stream.read(&mut chunk).unwrap();
            assert!(count > 0, "unexpected request EOF");
            request.extend_from_slice(&chunk[..count]);
            if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..end]);
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length: ")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                expected_len = Some(end + 4 + content_length);
            }
            if expected_len.is_some_and(|length| request.len() >= length) {
                break;
            }
        }
        String::from_utf8(request).unwrap()
    }

    fn fixture_response(request_count: usize, address: String, destination: String) -> String {
        match request_count {
            0 => r#"{"name":"operations/test"}"#.to_string(),
            1 => format!(
                r#"{{"done":true,"response":{{"generatedVideos":[{{"uri":"http://{address}/video"}}]}}}}"#
            ),
            _ => format!("REDIRECT:{destination}"),
        }
    }

    #[tokio::test]
    async fn video_redirect_download_omits_gemini_credentials() {
        let destination = TcpListener::bind("127.0.0.1:0").unwrap();
        let destination_address = destination.local_addr().unwrap();
        let destination_server = thread::spawn(move || {
            let (mut stream, _) = destination.accept().unwrap();
            let request = read_fixture_request(&mut stream);
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 17\r\nConnection: close\r\n\r\nexact-video-bytes").unwrap();
            request
        });
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for index in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_fixture_request(&mut stream);
                requests.push(request);
                let body = fixture_response(
                    index,
                    address.to_string(),
                    format!("http://{destination_address}/media?signature=hidden"),
                );
                let response = if let Some(location) = body.strip_prefix("REDIRECT:") {
                    format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                stream.write_all(response.as_bytes()).unwrap();
            }
            requests
        });
        let client = build_client(Duration::from_secs(5)).unwrap();
        let auth = ProviderAuth {
            base_url: format!("http://{address}/v1beta"),
            api_key: "dummy-test-key".to_string(),
        };
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("video.mp4");
        generate_video_veo(
            &client,
            &auth,
            "test",
            "models/test",
            &[],
            None,
            None,
            None,
            None,
            &output,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&output).unwrap(), b"exact-video-bytes");
        let requests = server.join().unwrap();
        assert!(requests
            .iter()
            .all(|request| request.contains("x-goog-api-key: dummy-test-key")));
        let redirected = destination_server.join().unwrap();
        assert!(!redirected.to_ascii_lowercase().contains("x-goog-api-key"));
        assert!(!redirected.contains("dummy-test-key"));
    }

    #[tokio::test]
    async fn video_redirect_download_rejects_non_loopback_http() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for index in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let _request = read_fixture_request(&mut stream);
                let body = fixture_response(
                    index,
                    address.to_string(),
                    "http://example.com/media".to_string(),
                );
                let response = if let Some(location) = body.strip_prefix("REDIRECT:") {
                    format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        let client = build_client(Duration::from_secs(5)).unwrap();
        let auth = ProviderAuth {
            base_url: format!("http://{address}/v1beta"),
            api_key: "dummy-test-key".to_string(),
        };
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("video.mp4");
        let error = generate_video_veo(
            &client,
            &auth,
            "test",
            "models/test",
            &[],
            None,
            None,
            None,
            None,
            &output,
        )
        .await
        .unwrap_err();
        assert!(format!("{error:#}").contains("requires HTTPS"), "{error:#}");
        assert!(!output.exists());
        server.join().unwrap();
    }

    #[test]
    fn remote_video_redirect_cannot_use_loopback_http() {
        let current = Url::parse("https://generativelanguage.googleapis.com/video").unwrap();
        let next = Url::parse("http://127.0.0.1/media").unwrap();
        let error = validate_video_redirect(&current, &next).unwrap_err();
        assert!(error.to_string().contains("requires HTTPS"));

        let current = Url::parse("https://127.0.0.1/video").unwrap();
        assert!(validate_video_redirect(&current, &next).is_err());
    }

    #[test]
    fn gemini_prompt_block_reason_is_an_error() {
        let response = json!({
            "promptFeedback": {
                "blockReason": "SAFETY",
                "blockReasonMessage": "Prompt blocked for safety reasons."
            }
        });

        let error = extract_text(&response).unwrap_err();
        assert!(
            error.to_string().contains("SAFETY"),
            "Gemini promptFeedback.blockReason must fail with the provider's reason: {error}"
        );
    }

    #[test]
    fn gemini_safety_finish_without_text_is_an_error() {
        let response = json!({
            "candidates": [{"finishReason": "SAFETY", "content": {"parts": []}}]
        });

        let error = extract_text(&response).unwrap_err();
        assert!(
            error.to_string().contains("SAFETY"),
            "Gemini finishReason must fail when no visible text was returned: {error}"
        );
    }

    #[test]
    fn extract_text_from_candidates() {
        let resp = json!({
            "candidates": [
                {"content": {"parts": [{"text": "hi"}, {"text": " there"}]}}
            ]
        });
        assert_eq!(extract_text(&resp).unwrap(), "hi there");
    }

    #[test]
    fn extract_video_uri_prefers_generate_video_response() {
        let resp = json!({
            "response": {
                "generateVideoResponse": {
                    "generatedSamples": [
                        {"video": {"uri": "gs://bucket/video.mp4"}}
                    ]
                }
            }
        });
        assert_eq!(
            extract_video_uri(&resp),
            Some("gs://bucket/video.mp4".to_string())
        );
    }

    #[test]
    fn validate_generated_video_download_uri_prefers_gcs_guidance() {
        let err = validate_generated_video_download_uri(
            "gs://bucket/video.mp4",
            "https://generativelanguage.googleapis.com/v1beta",
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("video is stored in GCS"));
        assert!(msg.contains("gs://bucket/video.mp4"));
        assert!(!msg.contains("untrusted Gemini URL"));
    }

    #[test]
    fn parse_usage_reads_nested_operation_response_usage() {
        let resp = json!({
            "response": {
                "usageMetadata": {
                    "promptTokenCount": 11,
                    "candidatesTokenCount": 7,
                    "thoughtsTokenCount": 3,
                    "totalTokenCount": 21
                }
            }
        });
        let usage = parse_usage(&resp);
        assert_eq!(usage.input_tokens, Some(11));
        assert_eq!(usage.output_tokens, Some(7));
        assert_eq!(usage.thoughts_tokens, Some(3));
        assert_eq!(usage.total_tokens, Some(21));
    }
}
