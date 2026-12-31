use crate::config::{get_i64, set};
use crate::window::*;
use log::warn;
use std::{io::Read, net::TcpListener, sync::Arc, thread, time::Duration};
const MAX_BODY: u64 = 1024 * 1024;

fn allowed(request: &Request, token: &str, port: i64) -> bool {
    let header = |name: &'static str| {
        request
            .headers()
            .iter()
            .find(|h| h.field.equiv(name))
            .map(|h| h.value.as_str())
    };
    let host = header("Host").unwrap_or_default();
    let auth = header("Authorization").unwrap_or_default();
    let trusted = !token.is_empty() && auth == format!("Bearer {token}");
    (host == format!("127.0.0.1:{port}") || host.eq_ignore_ascii_case(&format!("localhost:{port}")))
        && (trusted
            || (token.is_empty()
                && header("Origin").is_none()
                && header("Sec-Fetch-Site").is_none()))
}

use tauri_plugin_notification::NotificationExt;
use tiny_http::{Request, Response, Server};

use crate::APP;

// Windows 上连接会继承监听套接字的超时。限制一次读写的空闲时间，不限制整段传输时长。
fn bind_server(port: i64, timeout: Duration) -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind(format!("127.0.0.1:{port}"))?;
    let socket = socket2::SockRef::from(&listener);
    socket.set_read_timeout(Some(timeout))?;
    socket.set_write_timeout(Some(timeout))?;
    Ok(listener)
}

#[cfg(windows)]
#[test]
fn accepted_connections_have_idle_timeouts() {
    let timeout = Duration::from_millis(250);
    let listener = bind_server(0, timeout).unwrap();
    let _client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (stream, _) = listener.accept().unwrap();
    assert_eq!(stream.read_timeout().unwrap(), Some(timeout));
    assert_eq!(stream.write_timeout().unwrap(), Some(timeout));
}

pub fn start_server() {
    let port = match get_i64("server_port") {
        Some(v) => v,
        None => {
            set("server_port", 60828);
            60828
        }
    };
    thread::spawn(move || {
        let result = bind_server(port, Duration::from_secs(10))
            .map_err(Into::into)
            .and_then(|listener| Server::from_listener(listener, None));
        let server = match result {
            Ok(v) => v,
            Err(e) => {
                let _ = APP
                    .get()
                    .unwrap()
                    .notification()
                    .builder()
                    .title("Server start failed")
                    .body("Please Change Server Port and restart the application")
                    .show();
                warn!("Server start failed: {}", e);
                return;
            }
        };
        // 读取大正文可能等待客户端。固定工作线程数，其他请求仍能唤起窗口。
        let server = Arc::new(server);
        let other = server.clone();
        thread::spawn(move || serve(&other, port));
        serve(&server, port);
    });
}

fn serve(server: &Server, port: i64) {
    for request in server.incoming_requests() {
        let token = crate::config::get_str("server_token").unwrap_or_default();
        if !allowed(&request, &token, port) {
            let _ = request.respond(Response::empty(403));
        } else if !matches!(
            request.method(),
            tiny_http::Method::Get | tiny_http::Method::Post
        ) {
            let _ = request.respond(Response::empty(405));
        } else if request.body_length().unwrap_or_default() > MAX_BODY as usize {
            let _ = request.respond(Response::empty(413));
        } else {
            http_handle(request);
        }
    }
}

/// 把 url 拆成路径和查询串，再按路径分派。
/// 之前是拿完整 url 做精确字符串匹配（"/ocr_recognize?screenshot=false"），
/// 客户端多带一个参数就落到未知分支、而且不响应，调用方只能等到超时。
fn http_handle(request: Request) {
    let url = request.url().to_string();
    let (path, query) = match url.split_once('?') {
        Some((p, q)) => (p, q),
        None => (url.as_str(), ""),
    };
    log::debug!("Local API request");

    // 旧行为：url 以 "false" 结尾表示不截图，直接弹识别窗口
    let screenshot = !query
        .split('&')
        .any(|kv| kv.eq_ignore_ascii_case("screenshot=false"));

    match path {
        "/" | "/translate" => handle_translate(request, false),
        "/config" => handle_config(request),
        "/study_translate" => handle_translate(request, true),
        "/selection_translate" => handle_selection_translate(request),
        "/input_translate" => handle_input_translate(request),
        "/ocr_recognize" => handle_ocr_recognize(request, screenshot),
        "/ocr_translate" => handle_ocr_translate(request, screenshot),
        _ => {
            warn!("Unknown local API route");
            let response = Response::from_string("not found").with_status_code(404);
            let _ = request.respond(response);
        }
    }
}

fn handle_config(request: Request) {
    config_window();
    response_ok(request);
}

fn handle_translate(mut request: Request, study: bool) {
    let mut content = String::new();
    if let Err(e) = request
        .as_reader()
        .take(MAX_BODY + 1)
        .read_to_string(&mut content)
    {
        bad_request(request, "read body", e);
        return;
    }
    if content.len() as u64 > MAX_BODY {
        let _ = request.respond(Response::empty(413));
        return;
    }
    if study {
        study_translate_text(content)
    } else {
        text_translate(content)
    }
    response_ok(request);
}

fn handle_selection_translate(request: Request) {
    selection_translate();
    response_ok(request);
}

fn handle_input_translate(request: Request) {
    input_translate();
    response_ok(request);
}

fn handle_ocr_recognize(request: Request, screenshot: bool) {
    if screenshot {
        ocr_recognize();
    } else {
        recognize_window();
    }
    response_ok(request);
}

fn handle_ocr_translate(request: Request, screenshot: bool) {
    if screenshot {
        ocr_translate();
    } else {
        image_translate();
    }
    response_ok(request);
}

/// 请求体读不出来时回 400 并退出。
/// 客户端异常断开也要让工作线程继续接收后续请求。
fn bad_request(request: Request, stage: &str, err: impl std::fmt::Debug) {
    warn!("request {} failed: {:?}", stage, err);
    let response = Response::from_string("bad request").with_status_code(400);
    let _ = request.respond(response);
}

fn response_ok(request: Request) {
    let response = Response::from_string("ok");
    if let Err(e) = request.respond(response) {
        // 客户端提前断开是常态（端口探测、脚本超时），不能让它拖死服务线程
        warn!("respond failed: {:?}", e);
    }
}
