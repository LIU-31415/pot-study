use crate::config::{get_i64, set};
use crate::window::*;
use log::{info, warn};
use std::thread;
use tauri::api::notification;
use tiny_http::{Request, Response, Server};

use crate::APP;

pub fn start_server() {
    let port = match get_i64("server_port") {
        Some(v) => v,
        None => {
            set("server_port", 60828);
            60828
        }
    };
    // 通知要带上本应用的 identifier，否则 Windows 找不到对应的
    // AppUserModelID，提示会被静默丢弃。这里原来写的是 com.pot-spp.com。
    let identifier = APP
        .get()
        .map(|a| a.config().tauri.bundle.identifier.clone())
        .unwrap_or_else(|| "com.lzc.pot-study".to_string());
    thread::spawn(move || {
        let server = match Server::http(format!("127.0.0.1:{port}")) {
            Ok(v) => v,
            Err(e) => {
                let _ = notification::Notification::new(&identifier)
                    .title("Server start failed")
                    .body("Please Change Server Port and restart the application")
                    .show();
                warn!("Server start failed: {}", e);
                return;
            }
        };
        for request in server.incoming_requests() {
            http_handle(request);
        }
    });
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
    info!("Handle {} request", url);

    // 旧行为：url 以 "false" 结尾表示不截图，直接弹识别窗口
    let screenshot = !query
        .split('&')
        .any(|kv| kv.eq_ignore_ascii_case("screenshot=false"));

    match path {
        "/" | "/translate" => handle_translate(request),
        "/config" => handle_config(request),
        "/study_translate" => handle_study_translate(request),
        "/selection_translate" => handle_selection_translate(request),
        "/input_translate" => handle_input_translate(request),
        "/ocr_recognize" => handle_ocr_recognize(request, screenshot),
        "/ocr_translate" => handle_ocr_translate(request, screenshot),
        _ => {
            warn!("Unknown request url: {}", url);
            let response = Response::from_string("not found").with_status_code(404);
            let _ = request.respond(response);
        }
    }
}

fn handle_config(request: Request) {
    config_window();
    response_ok(request);
}

fn handle_translate(mut request: Request) {
    let mut content = String::new();
    if let Err(e) = request.as_reader().read_to_string(&mut content) {
        bad_request(request, "read body", e);
        return;
    }
    text_translate(content);
    response_ok(request);
}

fn handle_study_translate(mut request: Request) {
    let mut content = String::new();
    if let Err(e) = request.as_reader().read_to_string(&mut content) {
        bad_request(request, "read body", e);
        return;
    }
    study_translate_text(content);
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
/// 这个函数跑在 server 的单线程循环里，任何 panic 都会让整个本地服务停摆，
/// 之后所有接口都不响应，直到重启应用。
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
