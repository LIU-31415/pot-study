use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, Url};
use std::sync::Mutex;
use std::{collections::HashMap, time::Duration};
use tauri::{Emitter, Manager, WebviewWindow as Window};
use tokio::sync::oneshot;

#[derive(serde::Deserialize)]
pub struct ModelRequest {
    url: String,
    headers: HashMap<String, String>,
    body: Option<String>,
}

fn validate(request: &ModelRequest) -> Result<Url, String> {
    let url = Url::parse(&request.url).map_err(|_| "Invalid URL")?;
    let path = url.path().trim_end_matches('/');
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !(if request.body.is_some() {
            path.ends_with("/chat/completions")
                || path.ends_with(":streamGenerateContent")
                || path.ends_with("/api/chat")
        } else {
            path.ends_with("/models")
        })
    {
        return Err("Unsupported model endpoint".into());
    }
    if !request.headers.keys().all(|k| {
        matches!(
            k.to_ascii_lowercase().as_str(),
            "authorization" | "api-key" | "content-type" | "accept" | "user-agent"
        )
    }) {
        return Err("Unsupported model header".into());
    }
    Ok(url)
}

// 连接池只在本进程内复用。代理设置改变后按新环境创建客户端。
#[derive(Default)]
struct ClientPool {
    proxy: Vec<Option<std::ffi::OsString>>,
    client: Option<Client>,
}

fn loopback(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    host.eq_ignore_ascii_case("localhost")
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn model_client(url: &Url) -> Result<Client, String> {
    static DIRECT: once_cell::sync::Lazy<Mutex<ClientPool>> =
        once_cell::sync::Lazy::new(Default::default);
    static PROXIED: once_cell::sync::Lazy<Mutex<ClientPool>> =
        once_cell::sync::Lazy::new(Default::default);
    let proxy = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]
        .into_iter()
        .map(std::env::var_os)
        .collect::<Vec<_>>();
    // 清空环境变量后 reqwest 仍可能读取 Windows 注册表。本机模型始终直连。
    let direct = loopback(url) || proxy[..3].iter().all(Option::is_none);
    let clients = if direct { &DIRECT } else { &PROXIED };
    let mut pool = clients.lock().map_err(|_| "HTTP client unavailable")?;
    if let Some(client) = &pool.client {
        if pool.proxy == proxy {
            return Ok(client.clone());
        }
    }
    let builder = Client::builder();
    let client = if direct { builder.no_proxy() } else { builder }
        .redirect(reqwest::redirect::Policy::none())
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(3)
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| "HTTP client failed")?;
    *pool = ClientPool {
        proxy,
        client: Some(client.clone()),
    };
    Ok(client)
}

async fn stream(window: &Window, id: &str, request: ModelRequest) -> Result<(), String> {
    let url = validate(&request)?;
    // 仅合并按行解码的 OpenAI SSE。其他服务的解析器可能依赖网络块边界。
    let batch = url
        .path()
        .trim_end_matches('/')
        .ends_with("/chat/completions");
    let client = model_client(&url)?;
    let mut builder = match request.body {
        Some(body) => client.post(url).body(body),
        None => client.get(url),
    };
    for (k, v) in request.headers {
        builder = builder.header(k, v);
    }
    let mut response = builder
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    window
        .emit_to(
            window.label(),
            "model-response",
            (id, serde_json::json!({"status":response.status().as_u16()})),
        )
        .map_err(|_| "Window closed")?;
    let send = |bytes: &[u8]| {
        window
            .emit_to(
                window.label(),
                "model-response",
                (id, STANDARD.encode(bytes)),
            )
            .map_err(|_| "Window closed".to_owned())
    };
    let mut size = 0;
    let mut pending = Vec::new();
    let mut deadline = tokio::time::Instant::now();
    loop {
        let read = response.chunk();
        tokio::pin!(read);
        // 首块直达。后续小块最多等一帧，定时发送时继续使用同一次网络读取。
        let result = if pending.is_empty() {
            read.await
        } else {
            match tokio::time::timeout_at(deadline, &mut read).await {
                Ok(result) => result,
                Err(_) => {
                    send(&pending)?;
                    pending.clear();
                    read.await
                }
            }
        };
        let Some(bytes) = result.map_err(|e| e.without_url().to_string())? else {
            if !pending.is_empty() {
                send(&pending)?;
            }
            break;
        };
        size += bytes.len();
        if size > 32 * 1024 * 1024 {
            return Err("Model response too large".into());
        }
        if !batch || size == bytes.len() {
            send(&bytes)?;
            continue;
        }
        if pending.is_empty() {
            deadline = tokio::time::Instant::now() + Duration::from_millis(16);
        }
        pending.extend_from_slice(&bytes);
        if pending.len() >= 4096 || tokio::time::Instant::now() >= deadline {
            send(&pending)?;
            pending.clear();
        }
    }
    window
        .emit_to(window.label(), "model-response", (id, ()))
        .map_err(|_| "Window closed".to_owned())
}

// 同步登记任务，确保紧接着到达的取消命令不会早于登记。关闭窗口也要停止等待中的网络请求。
#[derive(Default)]
pub struct PendingRequests(Mutex<HashMap<(String, String), oneshot::Sender<()>>>);

impl PendingRequests {
    fn register(&self, label: &str, id: &str) -> Result<oneshot::Receiver<()>, String> {
        let mut tasks = self.0.lock().unwrap();
        let key = (label.to_owned(), id.to_owned());
        if tasks.contains_key(&key) {
            return Err("Duplicate model request".into());
        }
        let (tx, rx) = oneshot::channel();
        tasks.insert(key, tx);
        Ok(rx)
    }

    fn remove(&self, label: &str, id: String) {
        self.0.lock().unwrap().remove(&(label.to_owned(), id));
    }

    pub fn close(&self, label: &str) {
        self.0
            .lock()
            .unwrap()
            .retain(|(owner, _), _| owner != label);
    }
}

#[tauri::command]
pub fn cancel_model(window: Window, id: String) {
    window.state::<PendingRequests>().remove(window.label(), id);
}

#[tauri::command]
pub fn model_request(window: Window, id: String, request: ModelRequest) -> Result<(), String> {
    if !matches!(window.label(), "translate" | "config")
        || id.len() != 36
        || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
    {
        return Err("Invalid model request".into());
    }
    let rx = window
        .state::<PendingRequests>()
        .register(window.label(), &id)?;
    tauri::async_runtime::spawn(async move {
        tokio::select! {
            biased;
            _ = rx => (),
            result = stream(&window, &id, request) => {
                if let Err(message) = result {
                    let _ = window.emit_to(window.label(),"model-response", (&id,serde_json::json!({"error":message})));
                }
                window.state::<PendingRequests>().remove(window.label(), id);
            }
        }
    });
    Ok(())
}

#[test]
fn cancellation_is_scoped_to_owner() {
    use tokio::sync::oneshot::error::TryRecvError;
    let tasks = PendingRequests::default();
    let mut a = tasks.register("translate", "a").unwrap();
    let mut b = tasks.register("translate", "b").unwrap();
    let mut c = tasks.register("config", "a").unwrap();
    assert!(tasks.register("translate", "a").is_err());
    tasks.remove("translate", "a".into());
    assert_eq!(a.try_recv(), Err(TryRecvError::Closed));
    assert_eq!(b.try_recv(), Err(TryRecvError::Empty));
    tasks.close("translate");
    assert_eq!(b.try_recv(), Err(TryRecvError::Closed));
    assert_eq!(c.try_recv(), Err(TryRecvError::Empty));
}

#[test]
fn model_endpoints_only() {
    let mut req = ModelRequest {
        url: "http://127.0.0.1:3425/v1/models".into(),
        headers: HashMap::new(),
        body: None,
    };
    assert!(validate(&req).is_ok());
    req.body = Some("{}".into());
    assert!(validate(&req).is_err());
    req.url = "https://example.org/v1/chat/completions".into();
    assert!(validate(&req).is_ok());
}

#[test]
fn accepts_ollama_sdk_headers() {
    let mut request = ModelRequest {
        url: "http://localhost:11434/api/chat".into(),
        headers: HashMap::from([
            ("User-Agent".into(), "ollama-js".into()),
            ("Accept".into(), "application/json".into()),
            ("Content-Type".into(), "application/json".into()),
        ]),
        body: Some("{}".into()),
    };
    assert!(validate(&request).is_ok());
    request.headers.insert("Host".into(), "example.org".into());
    assert!(validate(&request).is_err());
}

#[test]
fn local_model_routes_are_explicit() {
    for host in ["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST.", "[::1]"] {
        assert!(loopback(
            &Url::parse(&format!("http://{host}:1234/v1/models")).unwrap()
        ));
    }
    for host in ["localhost.example.org", "192.168.1.2", "example.com"] {
        assert!(!loopback(
            &Url::parse(&format!("https://{host}/v1/models")).unwrap()
        ));
    }
}
